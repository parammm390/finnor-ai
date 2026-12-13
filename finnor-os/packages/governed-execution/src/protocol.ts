/** Bounded canonical encoding for protected commitments and verification. */
import {createHash, sign, verify, type KeyObject} from 'node:crypto';

export class LedgerFault extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export const EVIDENCE_BYTE_LIMIT = 8 * 1024 * 1024;
const MAX_NODES = 100_000;
const MAX_DEPTH = 64;
const NATIVE_ENCODING = 'NATIVE_UTF8_SHA256_V1';
const CANONICAL_ENCODING = 'S6_CANONICAL_JSON_V1';

class ExactUtf8 {
  #digest?: string;
  #length?: number;
  #bytes?: Buffer;

  constructor(readonly text: string) {}

  get byteLength(): number { return this.#length ??= this.#bytes?.length ?? Buffer.byteLength(this.text); }

  digest(): string { return this.#digest ??= createHash('sha256').update(this.#bytes ?? this.text).digest('hex'); }

  sign(key: KeyObject): Buffer { return sign(null, this.#cryptoBytes(), key); }

  verify(key: KeyObject, signature: Buffer): boolean { return verify(null, this.#cryptoBytes(), key, signature); }

  // Network frames receive their own buffer and cannot mutate a preimage
  // already authenticated or retained for another use.
  copyBytes(): Buffer { return Buffer.from(this.text, 'utf8'); }

  #cryptoBytes(): Buffer { return this.#bytes ??= Buffer.from(this.text, 'utf8'); }
}

/** An immutable fragment of the historical S6 canonical encoding. */
export interface CanonicalContentSpan extends JsonFootprint {
  offset: number;
}

const fragmentToken = Symbol();
const verifiedFragments = new WeakSet<CanonicalPreimageV1>();
export class CanonicalPreimageV1 extends ExactUtf8 {
  private constructor(token: symbol, text: string, readonly nodes: number, readonly depth: number) {
    super(text);
    // TypeScript private constructors alone do not protect JS callers.
    if (token !== fragmentToken) throw new LedgerFault(400, 'NON_CANONICAL_JSON');
    verifiedFragments.add(this);
    Object.freeze(this);
  }

  // Only trusted assemblers supply fragments. JSON decoded at a boundary can
  // never supply one. Splicing charges every occurrence against the enclosing
  // node, depth and byte limits, including repeats of the same fragment.
  static encode(value: unknown, byteFault?: LedgerFault): CanonicalPreimageV1 {
    const encoded = encode(value, true, byteFault);
    return new CanonicalPreimageV1(fragmentToken, encoded.text, encoded.nodes, encoded.depth);
  }

  /** Untrusted input cannot introduce an already-encoded fragment. */
  static fromJson(value: unknown, byteFault?: LedgerFault): CanonicalPreimageV1 {
    const encoded = encode(value, false, byteFault);
    return new CanonicalPreimageV1(fragmentToken, encoded.text, encoded.nodes, encoded.depth);
  }

  /** Independently accept exact canonical UTF-8 text. Most canonical
   * objects survive JSON.parse in canonical key order. Verify that order and
   * use the native JSON writer, with the legacy encoder for reordered keys. */
  static parseExact(text: string, freeze = false) {
    if (text.length > EVIDENCE_BYTE_LIMIT || Buffer.byteLength(text) > EVIDENCE_BYTE_LIMIT) {
      throw new LedgerFault(413, 'EVIDENCE_PREIMAGE_BYTE_BOUND');
    }
    const value: unknown = JSON.parse(text);
    let nodes = 0, depth = 0;
    const orderedShapes = new Map<string, string[]>();
    let inOrder = true;
    // The parsed tree belongs exclusively to this call. Freeze its nodes in
    // the same pass that charges the bundle footprint, including on the
    // fallback for integer keys. No trust is inherited by a later snapshot.
    function inspect(v: unknown, level: number): void {
      if (++nodes > MAX_NODES || level > MAX_DEPTH) throw new LedgerFault(413, 'JSON_COMPLEXITY_LIMIT');
      if (level > depth) depth = level;
      if (v === null || typeof v !== 'object') return;
      if (Array.isArray(v)) {
        for (const item of v) inspect(item, level + 1);
      } else {
        const record = v as Record<string, unknown>, keys = Object.keys(record);
        if (inOrder) {
          const shape = keys.length >= 4 && keys.length <= 32 ? keys.join('\0') : null;
          const previous = shape !== null && shape.length <= 4096 ? orderedShapes.get(shape) : undefined;
          if (!previous || keys.length !== previous.length || !keys.every((key, index) => key === previous[index])) {
            if (keys.some((key,index) => index > 0 && keys[index-1]!.localeCompare(key) > 0)) inOrder = false;
            else if (shape !== null && shape.length <= 4096 && orderedShapes.size < 128) orderedShapes.set(shape, keys);
          }
        }
        for (const key of keys) inspect(record[key], level + 1);
      }
      if (freeze) Object.freeze(v);
    }
    inspect(value, 0);
    if (inOrder && JSON.stringify(value) === text) {
      return {value, preimage: new CanonicalPreimageV1(fragmentToken, text, nodes, depth)};
    }
    const preimage = this.encode(value);
    if (preimage.text !== text) throw new LedgerFault(400, 'NON_CANONICAL_EVIDENCE_PREIMAGE');
    return {value, preimage};
  }

  /** Index trusted fragments in the actual bytes written by the ledger.
   * The original encoding is still the complete canonical request. */
  static index(value: unknown, requested: ReadonlySet<CanonicalPreimageV1>) {
    if (!requested.size) return {preimage: this.encode(value), spans: new Map<CanonicalPreimageV1, CanonicalContentSpan>()};
    const positions = new Map<CanonicalPreimageV1, number>();
    const encoded = encode(value, true, undefined, {requested, positions});
    const spans = new Map<CanonicalPreimageV1, CanonicalContentSpan>();
    let previousCharacter = 0, previousByte = 0;
    // Traversal order is byte order. Convert only the disjoint gaps and
    // fragments, including non-ASCII characters, to UTF-8 lengths.
    for (const [fragment, character] of positions) {
      const offset = previousByte + Buffer.byteLength(encoded.text.slice(previousCharacter, character));
      const byteLength = fragment.byteLength;
      spans.set(fragment, {offset, byteLength, nodes: fragment.nodes, depth: fragment.depth});
      previousCharacter = character + fragment.text.length;
      previousByte = offset + byteLength;
    }
    return {preimage: new CanonicalPreimageV1(fragmentToken, encoded.text, encoded.nodes, encoded.depth), spans};
  }

  /** A nonempty JSON body plus a signature member, inside one named object. */
  checkSignedWrapper(field: string, signature: string, byteFault: LedgerFault): void {
    if (this.nodes + 2 > MAX_NODES || this.depth + 1 > MAX_DEPTH) {
      throw new LedgerFault(413, 'JSON_COMPLEXITY_LIMIT');
    }
    // Merge the two inner objects by removing two braces and adding a comma.
    const wrapper = canonical({[field]: {signature}});
    if (this.byteLength + Buffer.byteLength(wrapper) - 1 > EVIDENCE_BYTE_LIMIT) throw byteFault;
  }
}

export interface EvidenceReferenceIdentity {
  readonly id: string;
  readonly owner: string;
  readonly version: string;
  readonly contentDigest: string;
  readonly digestEncoding?: typeof NATIVE_ENCODING;
}

export interface EvidenceReference<Content = unknown> extends EvidenceReferenceIdentity {
  readonly content: Content;
}

type EvidencePreimageV1 =
  | {readonly encoding: typeof NATIVE_ENCODING; readonly bytes: ExactUtf8}
  | {readonly encoding: typeof CANONICAL_ENCODING; readonly bytes: CanonicalPreimageV1};

function referencePreimage(reference: {content: unknown; digestEncoding?: unknown}): EvidencePreimageV1 {
  if (reference.digestEncoding === undefined) {
    return {encoding: CANONICAL_ENCODING, bytes: CanonicalPreimageV1.encode(reference.content)};
  }
  if (reference.digestEncoding !== NATIVE_ENCODING || typeof reference.content !== 'string') {
    throw new LedgerFault(400, 'REFERENCE_DIGEST_ENCODING_UNSUPPORTED');
  }
  const bytes = new ExactUtf8(reference.content);
  if (bytes.byteLength > EVIDENCE_BYTE_LIMIT) throw new LedgerFault(400, 'REFERENCE_DIGEST_ENCODING_UNSUPPORTED');
  Object.freeze(bytes);
  return {encoding: NATIVE_ENCODING, bytes};
}

/** Reference digest contracts are distinct from an enclosing receipt or signature. */
export function referencePreimageDigest(reference: {content: unknown; digestEncoding?: unknown}): string {
  return referencePreimage(reference).bytes.digest();
}

/** Carries the original typed identity and exact preimage through a single
 * authority boundary. Native bytes are quoted as a string in a v1 envelope.
 * Canonical evidence is embedded as JSON. The internal encoding discriminator
 * is never written into an existing digest namespace or signed wire schema. */
export function prepareEvidenceReference(reference: EvidenceReference) {
  const {content, ...descriptor} = reference;
  const identity = Object.freeze(descriptor);
  const preimage = Object.freeze(referencePreimage(reference));
  const canonicalFields = Object.freeze({
    ...identity,
    content: preimage.encoding === NATIVE_ENCODING ? preimage.bytes.text : preimage.bytes,
  });
  return {identity, preimage, canonicalFields};
}

export function canonical(value: unknown): string {
  return encode(value, false).text;
}

function encode(value: unknown, allowFragments: boolean, byteFault?: LedgerFault,
  tracking?: {requested: ReadonlySet<CanonicalPreimageV1>; positions: Map<CanonicalPreimageV1, number>},
) {
  let nodes = 0;
  let depth = 0;
  let length = 0;
  const parts: string[] = [];
  const shapes = new Map<string, {keys: string[]; fields: ReadonlyArray<readonly [string, string]>}>();
  function fields(record: Record<string, unknown>) {
    const keys = Object.keys(record);
    // Multiple claims often have the same fields. Keep the cache local to the
    // encoder and prove the original key order on a hit, including locale ties.
    const shape = keys.length >= 4 && keys.length <= 32 ? keys.join('\0') : null;
    const cacheable = shape !== null && shape.length <= 4096;
    const previous = cacheable ? shapes.get(shape) : undefined;
    if (previous && keys.length === previous.keys.length && keys.every((key, i) => key === previous.keys[i])) {
      return previous.fields;
    }
    const sorted = [...keys].sort((a, b) => a.localeCompare(b))
      .map(key => [key, JSON.stringify(key) + ':'] as const);
    if (cacheable && shapes.size < 128) shapes.set(shape, {keys, fields: sorted});
    return sorted;
  }
  function write(text: string) {
    // UTF-16 length is a lower bound on UTF-8 bytes. Check the exact count
    // before returning even when non-ASCII text fits this preliminary bound.
    if (byteFault || tracking) length += text.length;
    if (byteFault && length > EVIDENCE_BYTE_LIMIT) throw byteFault;
    parts.push(text);
  }
  function visit(v: unknown, level: number): void {
    if (++nodes > MAX_NODES || level > MAX_DEPTH) throw new LedgerFault(413, 'JSON_COMPLEXITY_LIMIT');
    if (level > depth) depth = level;
    if (v === null) { write('null'); return; }
    if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) {
      write(JSON.stringify(v)); return;
    }
    if (Array.isArray(v)) {
      write('[');
      for (let i = 0, length = v.length; i < length; i++) {
        if (i) write(',');
        if (i in v) visit(v[i], level + 1);
      }
      write(']'); return;
    }
    if (v && typeof v === 'object') {
      if (allowFragments && v instanceof CanonicalPreimageV1) {
        if (!verifiedFragments.has(v)) throw new LedgerFault(400, 'NON_CANONICAL_JSON');
        nodes += v.nodes - 1;
        depth = Math.max(depth, level + v.depth);
        if (nodes > MAX_NODES || depth > MAX_DEPTH) throw new LedgerFault(413, 'JSON_COMPLEXITY_LIMIT');
        if (tracking?.requested.has(v)) {
          if (tracking.positions.has(v)) throw new LedgerFault(500, 'AMBIGUOUS_EVIDENCE_CONTENT_SPAN');
          tracking.positions.set(v, length);
        }
        write(v.text);
        return;
      }
      const prototype = Object.getPrototypeOf(v);
      if (prototype === Object.prototype || prototype === null) {
        const record = v as Record<string, unknown>;
        write('{');
        const ordered = fields(record);
        for (let i = 0; i < ordered.length; i++) {
          if (i) write(',');
          const [key, prefix] = ordered[i]!;
          write(prefix); visit(record[key], level + 1);
        }
        write('}'); return;
      }
    }
    throw new LedgerFault(400, 'NON_CANONICAL_JSON');
  }
  visit(value, 0);
  const text = parts.join('');
  if (byteFault && Buffer.byteLength(text) > EVIDENCE_BYTE_LIMIT) throw byteFault;
  return {text, nodes, depth};
}

export const REFERENCE_PREIMAGE_MEDIA_TYPE = 'application/vnd.finnor.s6.reference-preimages.v2';
export const REFERENCE_PREIMAGE_SCHEMA = 'finnor.s6.reference-preimage-snapshot.v2';
export const REFERENCE_SNAPSHOT_QUALIFICATION = 'AUTHENTICATED_REFERENCE_SNAPSHOT_ONLY_NO_EFFECT_AUTHORITY_OR_BUSINESS_TRUTH';
export const REFERENCE_PREIMAGE_REUSE_HEADER = 'x-finnor-reference-preimages';
export const REFERENCE_PREIMAGE_HEADER_LIMIT = 2 * 1024 * 1024;

export interface ReferencePreimageSlot {
  reference: EvidenceReferenceIdentity;
  checkpointDigest: string;
  contentBytes: number;
  receiptBytes: number;
  receiptDigest: string;
  reused: boolean;
}

export interface ReferencePreimageManifest {
  schema: typeof REFERENCE_PREIMAGE_SCHEMA;
  nonce: string;
  ids: string[];
  semanticOwner: string;
  tenantId: string;
  principalId: string;
  rightsRefs: string[];
  sequence: number;
  checkpointDigest: string | null;
  checkedAt: string;
  releaseId: string;
  verifierDigest: string;
  policyDigest: string;
  domain: string;
  results: Array<ReferencePreimageSlot | null>;
  executionAuthorityGranted: false;
  qualification: typeof REFERENCE_SNAPSHOT_QUALIFICATION;
}

export interface JsonFootprint {
  nodes: number;
  depth: number;
  byteLength: number;
}

export function referenceContentFootprint(proof: ReturnType<typeof prepareEvidenceReference>): JsonFootprint {
  return proof.preimage.encoding === NATIVE_ENCODING
    ? {nodes: 1, depth: 0, byteLength: Buffer.byteLength(JSON.stringify(proof.preimage.bytes.text))}
    : proof.preimage.bytes;
}

/** Check the full logical V1 envelope, even when the V2 wire omits a
 * previously verified frame. Each occurrence counts towards the bound. */
export function checkReferenceSnapshotFootprint(
  manifest: ReferencePreimageManifest,
  parts: ReadonlyArray<Readonly<{content: JsonFootprint; receipt: JsonFootprint}> | null>,
  byteFault: LedgerFault,
) {
  const envelope = CanonicalPreimageV1.encode({snapshot: {
    ...manifest,
    schema: 'finnor.s6.reference-snapshot.v1',
    results: manifest.results.map(slot => slot === null ? null : {reference: {...slot.reference, content: null}, receipt: null}),
    signature: 'A'.repeat(88),
  }});
  let {nodes, depth, byteLength} = envelope;
  for (const part of parts) {
    if (!part) continue;
    nodes += part.content.nodes + part.receipt.nodes - 2;
    depth = Math.max(depth, 5 + part.content.depth, 4 + part.receipt.depth);
    byteLength += part.content.byteLength + part.receipt.byteLength - 8;
  }
  if (nodes > MAX_NODES || depth > MAX_DEPTH) throw new LedgerFault(413, 'JSON_COMPLEXITY_LIMIT');
  if (byteLength > EVIDENCE_BYTE_LIMIT) throw byteFault;
}

export function referencePreimageReuseKey(slot: Omit<ReferencePreimageSlot, 'reused'>) {
  // The compact manifest still binds the precise historical receipt and
  // the original typed content, even when neither frame is retransmitted.
  return createHash('sha256').update(canonical({
    schema: 'finnor.s6.reference-preimage-reuse.v2',
    reference: slot.reference,
    receiptDigest: slot.receiptDigest,
    checkpointDigest: slot.checkpointDigest,
    contentBytes: slot.contentBytes,
    receiptBytes: slot.receiptBytes,
  })).digest('hex');
}
