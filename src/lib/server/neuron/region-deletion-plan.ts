import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import matter from '@11ty/gray-matter';

import { regionIdSchema } from '#lib/neuron/schema';

import { readRegions } from './regions';
import { CONTENT_DIR, fingerprint } from './storage';
import { listNeuronFiles, readNeuronSnapshot } from './store';

type FileChanges = Map<string, { before: string | null; after: string | null }>;

export async function planChange(changes: FileChanges, file: string, after: string | null) {
    const before = await readFile(file, 'utf8').catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === 'ENOENT') {
            return null;
        }
        throw cause;
    });
    if (before !== after) {
        changes.set(file, { before, after });
    }
}

async function filesUnder(directory: string): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true }).catch(
        (cause: NodeJS.ErrnoException) => {
            if (cause.code === 'ENOENT') {
                return [];
            }
            throw cause;
        },
    );
    const files: string[] = [];
    for (const entry of entries) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            files.push(...(await filesUnder(file)));
        } else if (entry.isFile()) {
            files.push(file);
        } else {
            throw new Error('Unsupported file in region storage.');
        }
    }
    return files;
}

function stripLinks(raw: string, ids: Set<string>) {
    return raw
        .replace(/!?\[([^\]]*)\]\(neuron:([a-zA-Z0-9_-]+)\)/g, (link, label, id) =>
            ids.has(id) ? label : link,
        )
        .replace(/neuron:([a-zA-Z0-9_-]+)/g, (link, id) => (ids.has(id) ? id : link));
}

export async function buildRegionDeletionPlan(id: string) {
    regionIdSchema.parse(id);
    const catalogFile = path.join(CONTENT_DIR, 'regions.json');
    const regions = await readRegions();
    const region = regions.find((item) => item.id === id);
    if (!region) {
        throw new Error(`Unknown region: ${id}`);
    }

    const snapshots = await Promise.all(
        (await listNeuronFiles()).map((file) => readNeuronSnapshot(file.slice(0, -3))),
    );
    const deleted = snapshots.filter(({ neuron }) => neuron.regions.includes(id));
    const ids = new Set(deleted.map(({ neuron }) => neuron.id));
    const changes = new Map<string, { before: string | null; after: string | null }>();
    const observations = new Map<string, string>();
    const retainedContent = new Map<string, string>();
    const candidateSources = new Set(deleted.flatMap(({ neuron }) => neuron.sources));
    for (const snapshot of snapshots) {
        observations.set(snapshot.neuron.id, snapshot.revision);
    }

    const change = (file: string, after: string | null) => planChange(changes, file, after);

    const catalog = JSON.parse(await readFile(catalogFile, 'utf8'));
    await change(
        catalogFile,
        JSON.stringify({ ...catalog, regions: regions.filter((r) => r.id !== id) }, null, 4) + '\n',
    );
    for (const { neuron, raw } of snapshots) {
        const file = path.join(CONTENT_DIR, 'neurons', `${neuron.id}.md`);
        retainedContent.set(file, raw);
        if (ids.has(neuron.id)) {
            await change(file, null);
            continue;
        }
        const parsed = matter(raw, {});
        const synapses = neuron.synapses.filter((edge) => !ids.has(edge.target));
        const body = stripLinks(parsed.content, ids);
        const replacementDeleted = neuron.supersededBy && ids.has(neuron.supersededBy);
        if (
            synapses.length === neuron.synapses.length &&
            body === parsed.content &&
            !replacementDeleted
        ) {
            continue;
        }
        parsed.data.synapses = synapses;
        if (replacementDeleted) {
            delete parsed.data.supersededBy;
            parsed.data.lifecycle = 'retracted';
        }
        parsed.data.updated = new Date().toISOString();
        await change(file, matter.stringify(body, parsed.data));
    }

    for (const directory of ['regions', 'reading-paths', 'history', 'proposals', 'maintenance']) {
        for (const file of await filesUnder(path.join(CONTENT_DIR, directory))) {
            const relative = path.relative(CONTENT_DIR, file).split(path.sep);
            const raw = await readFile(file, 'utf8');
            observations.set(file, fingerprint(raw));
            retainedContent.set(file, raw);
            if (directory === 'history' && ids.has(relative[1]) && file.endsWith('.md')) {
                for (const source of matter(raw, {}).data.sources ?? []) {
                    candidateSources.add(source);
                }
            }
            if (
                (directory === 'regions' && relative[1] === `${id}.md`) ||
                (directory === 'reading-paths' && relative[1] === `${id}.json`) ||
                (directory === 'history' && ids.has(relative[1])) ||
                (directory === 'history' &&
                    ['region-overviews', 'reading-paths'].includes(relative[1]) &&
                    relative[2] === id)
            ) {
                await change(file, null);
            } else if (directory === 'regions' && file.endsWith('.md')) {
                const parsed = matter(raw, {});
                const body = stripLinks(parsed.content, ids);
                if (body !== parsed.content) {
                    await change(file, matter.stringify(body, parsed.data));
                }
            } else if (directory === 'reading-paths' && file.endsWith('.json')) {
                const value = JSON.parse(raw);
                const steps = value.steps.filter((step: { id: string }) => !ids.has(step.id));
                if (steps.length !== value.steps.length) {
                    await change(file, JSON.stringify({ ...value, steps }));
                }
            } else if (
                directory === 'history' &&
                relative[1] === 'regions' &&
                file.endsWith('.json')
            ) {
                const value = JSON.parse(raw);
                if (value.regions?.some((entry: { id: string }) => entry.id === id)) {
                    await change(file, null);
                }
            } else if (directory === 'proposals' && file.endsWith('.json')) {
                const value = JSON.parse(raw);
                if (
                    ids.has(value.neuronId) ||
                    [...(value.base?.synapses ?? []), ...(value.patch?.synapses ?? [])].some(
                        (edge: { target: string }) => ids.has(edge.target),
                    ) ||
                    ids.has(value.patch?.supersededBy) ||
                    [...(value.base?.regions ?? []), ...(value.patch?.regions ?? [])].includes(id)
                ) {
                    await change(file, null);
                }
            } else if (directory === 'maintenance' && file.endsWith('.json')) {
                const value = JSON.parse(raw);
                if (
                    value.regions?.includes(id) ||
                    Object.keys(value.neurons ?? {}).some((key) => ids.has(key))
                ) {
                    await change(file, null);
                }
            }
        }
    }

    let removedArtifact = true;
    while (removedArtifact) {
        removedArtifact = false;
        for (const [file, raw] of retainedContent) {
            if (
                !file.startsWith(path.join(CONTENT_DIR, 'maintenance') + path.sep) ||
                changes.get(file)?.after === null
            ) {
                continue;
            }
            const value = JSON.parse(raw);
            if (
                (value.parents ?? []).some(
                    (parent: string) =>
                        changes.get(path.join(CONTENT_DIR, 'maintenance', `${parent}.json`))
                            ?.after === null,
                )
            ) {
                await change(file, null);
                removedArtifact = true;
            }
        }
    }
    for (const source of candidateSources) {
        if (!/^[a-f0-9]{64}$/.test(source)) {
            throw new Error('Invalid source ID in region storage.');
        }
        const referenced = [...retainedContent].some(([file, raw]) => {
            const value = changes.get(file);
            return (value ? value.after : raw)?.includes(source);
        });
        if (!referenced) {
            await change(path.join(CONTENT_DIR, 'sources', `${source}.json`), null);
        }
    }
    const operationsFile = path.join(CONTENT_DIR, 'operations.jsonl');
    const operations = await readFile(operationsFile, 'utf8').catch(
        (cause: NodeJS.ErrnoException) => {
            if (cause.code === 'ENOENT') {
                return null;
            }
            throw cause;
        },
    );
    if (operations !== null) {
        const lines = operations.split('\n').filter(Boolean);
        const retained = lines.filter((line) => !ids.has(JSON.parse(line).id));
        if (retained.length !== lines.length) {
            await change(operationsFile, retained.length ? retained.join('\n') + '\n' : '');
        }
    }
    const expectedRevision = fingerprint(
        JSON.stringify({
            region,
            observations: [...observations].sort(([a], [b]) => a.localeCompare(b)),
            files: [...changes]
                .map(([file, value]) => [file, value.before])
                .sort(([a], [b]) => String(a).localeCompare(String(b))),
        }),
    );
    return { region, deleted, ids, changes, expectedRevision };
}
