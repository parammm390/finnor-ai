import { gzipSync, gunzipSync } from 'node:zlib';
import type { AllocationClearingInput, CanonicalAllocationProblem } from '@finnor/shared-types';
import { AllocationContractError, isImmutableAllocationProblem, S5_INLINE_POLICIES, S5_MAX_POLICIES, S5_MAX_POLICY_BYTES } from './allocation-contracts';

export const S5_EXPANDED_CLEAR_BYTES = 12 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_PROBLEM_BYTES = S5_MAX_POLICY_BYTES + S5_EXPANDED_CLEAR_BYTES;
const CONFIDENTIAL_OWNER = 'Y4_CONFIDENTIAL_RELEASE';
const hasConfidentialRelease = (text:string) => text.includes('"owner":"Y4_CONFIDENTIAL_RELEASE"');

type Archive = {
  encoding: 'gzip-json-v1';
  uncompressedBytes: number;
  base64: string;
  owner?: typeof CONFIDENTIAL_OWNER;
};
type Evidence = Pick<CanonicalAllocationProblem, 'policies' | 'jointModel' | 'demandBindings' | 'funding'>;
type ArchivedProblem = Omit<CanonicalAllocationProblem, keyof Evidence> & { evidenceArchive: Archive };
const archivedPreimages = new WeakMap<CanonicalAllocationProblem, ArchivedProblem>();
type ArchivedRequest = { schema: 'finnor.s5.archived-clear-request.v1'; requestArchive: Archive };
export type StoredAllocationProblem = CanonicalAllocationProblem | ArchivedProblem;

function archive(value: unknown, limit: number): Archive {
  const text = JSON.stringify(value), uncompressedBytes = Buffer.byteLength(text);
  if (uncompressedBytes > limit) throw new AllocationContractError('LIMIT_EXCEEDED', 'S5 original evidence exceeds its byte bound');
  const base64 = gzipSync(text, { level: 1 }).toString('base64');
  if (base64.length > MAX_ARCHIVE_BYTES) throw new AllocationContractError('LIMIT_EXCEEDED', 'S5 archive exceeds 8 MiB');
  return { encoding: 'gzip-json-v1', uncompressedBytes, base64,
    // Keep the recursive release marker visible to the existing SQL privacy policy.
    ...(hasConfidentialRelease(text) ? { owner: CONFIDENTIAL_OWNER } : {}) };
}

function restore(value: Archive, limit: number): unknown {
  try {
    if (value.encoding !== 'gzip-json-v1' || !Number.isSafeInteger(value.uncompressedBytes) ||
        value.uncompressedBytes <= 0 || value.uncompressedBytes > limit ||
        typeof value.base64 !== 'string' || value.base64.length > MAX_ARCHIVE_BYTES)
      throw Error('Invalid evidence archive limits');
    const bytes = gunzipSync(Buffer.from(value.base64, 'base64'), { maxOutputLength: value.uncompressedBytes });
    const text = bytes.toString('utf8');
    if (bytes.length !== value.uncompressedBytes ||
        (hasConfidentialRelease(text) ? CONFIDENTIAL_OWNER : undefined) !== value.owner)
      throw Error('Invalid evidence archive provenance');
    return JSON.parse(text);
  } catch {
    throw new AllocationContractError('INVALID_CANDIDATE', 'S5 original evidence archive is invalid or incomplete');
  }
}

/** Archive carries the complete preimages. The problem digest is over the
 * original uncompressed problem and metadata used by SQL remains inline. */
export function archiveAllocationProblem(problem: CanonicalAllocationProblem): StoredAllocationProblem {
  if (problem.policies.length <= S5_INLINE_POLICIES) return problem;
  const cached = archivedPreimages.get(problem);
  if (cached) return cached;
  const { policies, jointModel, demandBindings, funding, ...rest } = problem;
  const evidenceArchive = Object.freeze(archive({ policies, jointModel, demandBindings, funding }, MAX_PROBLEM_BYTES));
  const archived = Object.freeze({ ...rest, evidenceArchive });
  if (isImmutableAllocationProblem(problem)) archivedPreimages.set(problem, archived);
  return archived;
}

export function restoreAllocationProblem(problem: StoredAllocationProblem): CanonicalAllocationProblem {
  if (!('evidenceArchive' in problem)) return problem;
  const { evidenceArchive, ...rest } = problem;
  const evidence = restore(evidenceArchive, MAX_PROBLEM_BYTES) as Evidence;
  if (!evidence || !Array.isArray(evidence.policies) || evidence.policies.length <= S5_INLINE_POLICIES ||
      evidence.policies.length > S5_MAX_POLICIES || !evidence.jointModel ||
      !Array.isArray(evidence.demandBindings) || !Array.isArray(evidence.funding))
    throw new AllocationContractError('INVALID_CANDIDATE', 'S5 original evidence archive lacks the complete portfolio');
  return { ...rest, policies: evidence.policies, jointModel: evidence.jointModel,
    demandBindings: evidence.demandBindings, funding: evidence.funding };
}

export function archiveAllocationRequest(input: AllocationClearingInput): AllocationClearingInput | ArchivedRequest {
  if (input.policyRefs.length <= S5_INLINE_POLICIES) return input;
  return { schema: 'finnor.s5.archived-clear-request.v1', requestArchive: archive(input, S5_EXPANDED_CLEAR_BYTES) };
}

export function restoreAllocationRequest(value: unknown): unknown {
  if (!value || typeof value !== 'object' || !('schema' in value) || value.schema !== 'finnor.s5.archived-clear-request.v1') return value;
  return restore((value as ArchivedRequest).requestArchive, S5_EXPANDED_CLEAR_BYTES);
}
