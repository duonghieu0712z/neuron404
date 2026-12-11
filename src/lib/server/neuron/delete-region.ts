import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import matter from '@11ty/gray-matter';
import { z } from 'zod';

import { DATA_DIR } from '#lib/server/data-dir';
import { createDb } from '#lib/server/db/client';
import { readMaintenanceState, statePath } from '#lib/server/maintenance/worker-state';

import { synchronizeIndexUnlocked } from './indexer';
import { readPartialReferences } from './partial-references';
import { buildRegionDeletionPlan, planChange } from './region-deletion-plan';
import { atomicWrite, CONTENT_DIR, fingerprint, markIndexDirty, withStorageLock } from './storage';

const deleteSchema = z.object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) });

export async function previewRegionDeletion(id: string) {
    return withStorageLock(async () => {
        const plan = await buildRegionDeletionPlan(id);
        return {
            expectedRevision: plan.expectedRevision,
            retractedNeurons: [...plan.changes].flatMap(([file, { before, after }]) => {
                if (
                    path.dirname(file) !== path.join(CONTENT_DIR, 'neurons') ||
                    before === null ||
                    after === null
                ) {
                    return [];
                }
                const previous = matter(before, {}).data;
                return previous.supersededBy && plan.ids.has(previous.supersededBy)
                    ? [{ id: previous.id as string, title: previous.title as string }]
                    : [];
            }),
            neurons: plan.deleted.map(({ neuron }) => ({
                id: neuron.id,
                title: neuron.title,
                shared: neuron.regions.some((region) => region !== id),
            })),
        };
    });
}

export async function deleteRegion(id: string, payload: unknown) {
    const { expectedRevision } = deleteSchema.parse(payload);
    return withStorageLock(async () => {
        const plan = await buildRegionDeletionPlan(id);
        if (plan.expectedRevision !== expectedRevision) {
            throw new Error('Region data changed. Reload the deletion preview before retrying.');
        }
        const changedNeurons: string[] = [];
        for (const [file, { before, after }] of [...plan.changes]) {
            if (
                path.dirname(file) !== path.join(CONTENT_DIR, 'neurons') ||
                before === null ||
                after === null
            ) {
                continue;
            }
            const neuronId = path.basename(file, '.md');
            changedNeurons.push(neuronId);
            for (const raw of [before, after]) {
                await planChange(
                    plan.changes,
                    path.join(CONTENT_DIR, 'history', neuronId, `${fingerprint(raw)}.md`),
                    raw,
                );
            }
        }
        if (changedNeurons.length) {
            const operationsFile = path.join(CONTENT_DIR, 'operations.jsonl');
            const current =
                plan.changes.get(operationsFile)?.after ??
                (await readFile(operationsFile, 'utf8').catch((cause: NodeJS.ErrnoException) => {
                    if (cause.code === 'ENOENT') {
                        return '';
                    }
                    throw cause;
                }));
            const entries = changedNeurons.map((neuronId) => {
                const value = plan.changes.get(
                    path.join(CONTENT_DIR, 'neurons', `${neuronId}.md`),
                )!;
                return JSON.stringify({
                    operation: 'update',
                    id: neuronId,
                    revision: fingerprint(value.after!),
                    previousRevision: fingerprint(value.before!),
                    at: new Date().toISOString(),
                });
            });
            await planChange(plan.changes, operationsFile, current + entries.join('\n') + '\n');
        }
        const state = await readMaintenanceState();
        state.jobs = Object.fromEntries(
            Object.entries(state.jobs).filter(
                ([, job]) =>
                    job.region !== id &&
                    !plan.ids.has(job.neuron ?? '') &&
                    !Object.keys(job.dependencies ?? {}).some((key) => plan.ids.has(key)),
            ),
        );
        state.dirtyNeurons = [
            ...new Set([
                ...state.dirtyNeurons.filter((key) => !plan.ids.has(key)),
                ...changedNeurons,
            ]),
        ];
        for (const key of plan.ids) {
            delete state.reviewRequests[key];
            delete state.scanErrors[key];
        }
        const references = await readPartialReferences();
        for (const [key, value] of Object.entries(references)) {
            if (plan.ids.has(key)) {
                delete references[key];
            } else {
                value.neurons = value.neurons.filter((target) => !plan.ids.has(target));
                value.regions = value.regions.filter((region) => region !== id);
            }
        }
        await planChange(plan.changes, statePath, JSON.stringify(state));
        await planChange(
            plan.changes,
            path.join(DATA_DIR, 'sync', 'references.json'),
            JSON.stringify(references, null, 2) + '\n',
        );
        const db = createDb();
        const applied: string[] = [];
        try {
            await markIndexDirty();
            for (const [file, { after }] of plan.changes) {
                applied.push(file);
                if (after === null) {
                    await rm(file, { force: true });
                } else {
                    await atomicWrite(file, after);
                }
            }
            await synchronizeIndexUnlocked(db);
        } catch (cause) {
            const failures: unknown[] = [];
            for (const file of applied.reverse()) {
                try {
                    const before = plan.changes.get(file)!.before;
                    if (before === null) {
                        await rm(file, { force: true });
                    } else {
                        await atomicWrite(file, before);
                    }
                } catch (error) {
                    failures.push(error);
                }
            }
            await markIndexDirty();
            if (failures.length) {
                throw new AggregateError(
                    [cause, ...failures],
                    'Region deletion failed and rollback was incomplete. Recover storage before retrying.',
                    { cause },
                );
            }
            try {
                await synchronizeIndexUnlocked(db);
            } catch (error) {
                throw new AggregateError(
                    [cause, error],
                    'Region deletion was rolled back, but the index needs recovery. Run neuron index.',
                    { cause: error },
                );
            }
            throw cause;
        } finally {
            db.$client.close();
        }
        return { id, deleted: true, deletedNeurons: [...plan.ids] };
    });
}
