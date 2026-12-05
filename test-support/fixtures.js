import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const examplesDir = path.join(repoRoot, 'examples');

export async function loadExample(name) {
  const raw = await readFile(path.join(examplesDir, name), 'utf8');
  return JSON.parse(raw);
}

export function examplePath(name) {
  return path.join(examplesDir, name);
}

/** 最小合法节点快照，测试可按需覆盖任意字段。 */
export function minimalNode(overrides = {}) {
  return {
    name: 'test-node',
    capacity: { cpu: '4', memory: '8Gi', 'ephemeral-storage': '50Gi', pods: '100' },
    kubeReserved: {},
    systemReserved: {},
    evictionHard: {},
    pods: [],
    ...overrides,
  };
}

export function makePod(name, overrides = {}) {
  return {
    name,
    namespace: 'default',
    phase: 'Running',
    ...overrides,
  };
}
