import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
const { createInflateRaw, inflateRawSync, deflateRawSync } = zlib;
import { posix } from 'node:path';
import { SaxesParser } from 'saxes';

export const ARTIFACT_LIMITS = Object.freeze({ bytes: 10_485_760, expandedBytes: 67_108_864, parts: 4096, xmlBytes: 8_388_608, xmlNodes: 200_000, xmlDepth: 128, irBytes: 16_777_216, pdfPages: 500, ratio: 1000, parseMs: 30_000 });
export class ArtifactError extends Error {
 constructor(readonly code: string, message: string = code) { super(message); this.name='ArtifactError'; }
}
export function ensure(value: unknown, code: string): asserts value { if (!value) throw new ArtifactError(code); }
export async function withArtifactDeadline<T>(work: Promise<T>, timeoutMs: number = ARTIFACT_LIMITS.parseMs): Promise<T> {
 ensure(Number.isSafeInteger(timeoutMs)&&timeoutMs>0&&timeoutMs<=120_000,'INVALID_ARTIFACT_PARSE_TIMEOUT');
 let timer: ReturnType<typeof setTimeout>|undefined;
 try {
  return await Promise.race([
   work,
   new Promise<T>((_resolve,reject)=>{timer=setTimeout(()=>reject(new ArtifactError('ARTIFACT_PARSE_TIMEOUT')),timeoutMs);}),
  ]);
 } finally {if(timer)clearTimeout(timer);}
}
export function sha256(value: string | Uint8Array): string { return createHash('sha256').update(value).digest('hex'); }
export function canonical(value: unknown): string {
 if(value===null) return 'null';
 if(typeof value==='number') { ensure(Number.isFinite(value),'NON_FINITE_NUMBER'); return Object.is(value,-0)?'0':JSON.stringify(value); }
 if(typeof value==='string'||typeof value==='boolean')return JSON.stringify(value);
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 ensure(typeof value==='object','INVALID_CANONICAL_VALUE');
 return '{'+Object.keys(value as object).filter(k=>(value as Record<string,unknown>)[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+canonical((value as Record<string,unknown>)[k])).join(',')+'}';
}
export const semanticHash=(value: unknown):string=>sha256(canonical(value));
const CRC_TABLE=Array.from({length:256},(_,n)=>{let c=n;for(let i=0;i<8;i++) c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
const nativeCrc = (zlib as { crc32?: (bytes: Uint8Array, previous: number) => number }).crc32;
export function crc32(bytes: Uint8Array, previous = 0): number {
  if (nativeCrc) return nativeCrc(bytes, previous);
  let crc = previous ^ 0xffffffff;
  for (let index = 0; index < bytes.length; index++) crc = CRC_TABLE[(crc ^ bytes[index]!) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
export function safePart(name:string):string {
 ensure(name.length>0&&name.length<=512&&!name.startsWith('/')&&!name.includes('\\')&&!/[\x00-\x1f\x7f]/.test(name),'UNSAFE_PART_PATH');
 ensure(!name.split('/').some(p=>p==='..'||p==='.'||p==='')&&!/^[a-z]+:/i.test(name),'UNSAFE_PART_PATH');
 ensure(!/%(?:2e|2f|5c)/i.test(name),'ENCODED_PART_PATH');return name;
}
export interface XmlNode { name:string; local:string; uri:string; attrs:Record<string,string>; children:XmlNode[]; text:string; start:number; openEnd:number; closeStart:number; end:number; path:string }
export const NS={sheet:'http://schemas.openxmlformats.org/spreadsheetml/2006/main',word:'http://schemas.openxmlformats.org/wordprocessingml/2006/main',presentation:'http://schemas.openxmlformats.org/presentationml/2006/main',drawing:'http://schemas.openxmlformats.org/drawingml/2006/main',rels:'http://schemas.openxmlformats.org/package/2006/relationships',officeRel:'http://schemas.openxmlformats.org/officeDocument/2006/relationships',content:'http://schemas.openxmlformats.org/package/2006/content-types'};
type XmlRetention = (node: XmlNode, parent: XmlNode, grandparent: XmlNode | undefined) => boolean;

export function parseXml(source: string, retain?: XmlRetention): XmlNode {
  const root = readXml(source, true, retain);
  ensure(root, "MISSING_XML_ROOT");
  return root;
}

function readXml(source: string, buildTree: boolean, retain?: XmlRetention): XmlNode | undefined {
  ensure(Buffer.byteLength(source) <= ARTIFACT_LIMITS.xmlBytes, "XML_TOO_LARGE");
  ensure(!/<!\s*(?:DOCTYPE|ENTITY)/i.test(source), "XML_DTD_FORBIDDEN");
  const parser = new SaxesParser({ xmlns: true, position: buildTree });
  const stack: Array<{ node: XmlNode; ordinals?: Map<string, number> }> = [];
  let root: XmlNode | undefined;
  let count = 0;
  let depth = 0;
  parser.on("error", () => { throw new ArtifactError("MALFORMED_XML"); });
  parser.on("opentag", tag => {
    ensure(++count <= ARTIFACT_LIMITS.xmlNodes && depth++ < ARTIFACT_LIMITS.xmlDepth, "XML_COMPLEXITY_LIMIT");
    if (!buildTree) return;
    const end = parser.position;
    const start = source.lastIndexOf("<", end - 1);
    const parent = stack.at(-1);
    let ordinal = 1;
    if (parent) {
      parent.ordinals ??= new Map();
      ordinal += parent.ordinals.get(tag.name) ?? 0;
      parent.ordinals.set(tag.name, ordinal);
    }
    const attrs: Record<string, string> = {};
    for (const attr of Object.values(tag.attributes)) attrs[attr.name] = attr.value;
    const path = (parent?.node.path ?? "") + "/" + tag.name + "[" + ordinal + "]";
    const node: XmlNode = {
      name: tag.name, local: tag.local, uri: tag.uri, attrs, children: [], text: "",
      start, openEnd: end, closeStart: end, end, path,
    };
    if (parent) parent.node.children.push(node);
    else { ensure(!root, "MULTIPLE_XML_ROOTS"); root = node; }
    stack.push({ node });
  });
  const appendText = (text: string) => {
    const parent = stack.at(-1);
    if (parent) parent.node.text += text;
  };
  if (buildTree) {
    parser.on("text", appendText);
    parser.on("cdata", appendText);
  }
  parser.on("closetag", tag => {
    depth--;
    if (!buildTree) return;
    const entry = stack.pop();
    ensure(entry, "MALFORMED_XML");
    entry.node.end = parser.position;
    entry.node.closeStart = tag.isSelfClosing ? entry.node.openEnd : source.lastIndexOf("</", entry.node.end - 1);
    const parent = stack.at(-1)?.node;
    if (parent && retain && !retain(entry.node, parent, stack.at(-2)?.node)) parent.children.pop();
  });
  parser.write(source).close();
  return root;
}
export function children(n:XmlNode,local:string,uri?:string):XmlNode[]{return n.children.filter(c=>c.local===local&&(!uri||c.uri===uri));}
export function descendants(n:XmlNode,local:string,uri?:string):XmlNode[]{const result:XmlNode[]=[];const visit=(x:XmlNode)=>{for(const c of x.children){if(c.local===local&&(!uri||c.uri===uri))result.push(c);visit(c);}};visit(n);return result;}
export function textContent(n:XmlNode):string{return n.text+n.children.map(textContent).join('');}
export function xmlEscape(value:string):string {ensure(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value),'INVALID_XML_TEXT');return value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&apos;');}
export interface XmlReplacement {start:number;end:number;value:string}
export function replaceXml(source:string,changes:XmlReplacement[]):string {
 const sorted=[...changes].sort((a,b)=>a.start-b.start);let last=0;let result='';
 for(const c of sorted){ensure(c.start>=last&&c.end>=c.start&&c.end<=source.length,'OVERLAPPING_XML_PATCH');result+=source.slice(last,c.start)+c.value;last=c.end;}
 result+=source.slice(last);readXml(result,false);return result;
}
export function innerReplacement(source:string,n:XmlNode,value:string):XmlReplacement {
 if(source.slice(n.start,n.openEnd).endsWith('/>'))return {start:n.start,end:n.end,value:source.slice(n.start,n.openEnd-2)+'>'+value+'</'+n.name+'>'};
 return {start:n.openEnd,end:n.closeStart,value};
}
export function attributeReplacement(source:string,n:XmlNode,key:string,value:string):XmlReplacement {
 const open=source.slice(n.start,n.openEnd);const escaped=key.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');const rx=new RegExp('\\s'+escaped+'\\s*=\\s*(["\'])(.*?)\\1');
 const attr=' '+key+'="'+xmlEscape(value)+'"';const next=rx.test(open)?open.replace(rx,attr):open.replace(/\/?\>$/,m=>attr+m);
 return {start:n.start,end:n.openEnd,value:next};
}
export interface Part {name:string;bytes:Buffer;hash:string}
export interface Relationship {id:string;type:string;target:string;external:boolean;resolved:string|null}
type OfficeFormat = "xlsx" | "xlsm" | "docx" | "pptx";
type ZipData = { readonly method: 0 | 8; readonly crc: number; readonly size: number; readonly coded: Buffer };
type ZipEntry = ZipData & { readonly name: string; readonly directory: boolean };
type VerifiedPart = ZipData & { readonly hash: string };
const packageCustody = Symbol("office package custody");
type PackageCustody = { readonly seal: typeof packageCustody } & (
  | { readonly kind: "streaming" }
  | { readonly kind: "verified-copy"; readonly parts: ReadonlyMap<string, VerifiedPart> }
);
const officeFormats = new Map<string, OfficeFormat>([
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml", "xlsx"],
  ["application/vnd.ms-excel.sheet.macroEnabled.main+xml", "xlsm"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml", "docx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml", "pptx"],
]);

function zipEntries(source: Buffer): ZipEntry[] {
  ensure(source.length >= 22, "INVALID_ZIP");
  let end = -1;
  for (let i = source.length - 22; i >= Math.max(0, source.length - 65557); i--) {
    if (source.readUInt32LE(i) === 0x06054b50 && i + 22 + source.readUInt16LE(i + 20) === source.length) {
      end = i;
      break;
    }
  }
  ensure(end >= 0, "INVALID_ZIP");
  ensure(source.readUInt16LE(end + 4) === 0 && source.readUInt16LE(end + 6) === 0, "MULTIDISK_UNSUPPORTED");
  const count = source.readUInt16LE(end + 10);
  const central = source.readUInt32LE(end + 16);
  ensure(count > 0 && count <= ARTIFACT_LIMITS.parts && count === source.readUInt16LE(end + 8), "ZIP_PART_LIMIT");
  ensure(central + source.readUInt32LE(end + 12) === end, "INVALID_ZIP_DIRECTORY");
  let at = central;
  let total = 0;
  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  const spans: Array<readonly [number, number]> = [];
  for (let i = 0; i < count; i++) {
    ensure(at + 46 <= end && source.readUInt32LE(at) === 0x02014b50, "INVALID_ZIP_ENTRY");
    const flags = source.readUInt16LE(at + 8);
    const method = source.readUInt16LE(at + 10);
    const crc = source.readUInt32LE(at + 16);
    const compressed = source.readUInt32LE(at + 20);
    const size = source.readUInt32LE(at + 24);
    const nameLength = source.readUInt16LE(at + 28);
    const extraLength = source.readUInt16LE(at + 30);
    const commentLength = source.readUInt16LE(at + 32);
    const offset = source.readUInt32LE(at + 42);
    ensure(!(flags & 1) && !(flags & 64), "ENCRYPTED_PACKAGE_UNSUPPORTED");
    ensure(method === 0 || method === 8, "ZIP_COMPRESSION_UNSUPPORTED");
    const recordEnd = at + 46 + nameLength + extraLength + commentLength;
    ensure(recordEnd <= end && nameLength > 0, "INVALID_ZIP_ENTRY");
    const rawName = source.subarray(at + 46, at + 46 + nameLength);
    const name = new TextDecoder("utf-8", { fatal: true }).decode(rawName);
    at = recordEnd;
    const directory = name.endsWith("/");
    safePart(directory ? name.slice(0, -1) : name);
    ensure(!names.has(name), "DUPLICATE_ZIP_PART");
    names.add(name);
    ensure(size <= ARTIFACT_LIMITS.expandedBytes && size / Math.max(compressed, 1) <= ARTIFACT_LIMITS.ratio, "ZIP_BOMB");
    total += size;
    ensure(total <= ARTIFACT_LIMITS.expandedBytes, "ZIP_EXPANSION_LIMIT");
    ensure(offset + 30 <= central && source.readUInt32LE(offset) === 0x04034b50, "INVALID_LOCAL_HEADER");
    const localNameLength = source.readUInt16LE(offset + 26);
    const from = offset + 30 + localNameLength + source.readUInt16LE(offset + 28);
    const to = from + compressed;
    ensure(to <= central && source.readUInt16LE(offset + 8) === method
      && source.readUInt16LE(offset + 6) === flags
      && source.subarray(offset + 30, offset + 30 + localNameLength).equals(rawName), "ZIP_HEADER_MISMATCH");
    spans.push([offset, to]);
    entries.push({ name, directory, method, crc, size, coded: source.subarray(from, to) });
  }
  ensure(at === end, "ZIP_DIRECTORY_SIZE_MISMATCH");
  spans.sort((a, b) => a[0] - b[0]);
  let previousEnd = 0;
  for (const [start, end] of spans) {
    ensure(start >= previousEnd, "OVERLAPPING_ZIP_ENTRIES");
    previousEnd = end;
  }
  return entries;
}

function decodedBytes(entry: ZipData): Buffer {
  if (entry.method === 0) return entry.coded;
  try {
    return inflateRawSync(entry.coded, { maxOutputLength: Math.max(entry.size, 1) });
  } catch {
    throw new ArtifactError("INVALID_COMPRESSED_PART");
  }
}

function decodeXml(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ArtifactError("UNSUPPORTED_XML_ENCODING");
  }
}

function verifyPart(entry: ZipEntry): string {
  const bytes = decodedBytes(entry);
  ensure(bytes.length === entry.size && crc32(bytes) === entry.crc, "ZIP_CHECKSUM_MISMATCH");
  if (entry.directory) ensure(entry.size === 0, "INVALID_ZIP_DIRECTORY_ENTRY");
  else if (isXml(entry.name)) readXml(decodeXml(bytes), false);
  return sha256(bytes);
}

function isXml(name: string) {
  return name.endsWith(".xml") || name.endsWith(".rels");
}

async function verifyStreamedPart(entry: ZipEntry, checkDeadline: () => void): Promise<string> {
  const inflater = createInflateRaw({ chunkSize: 64 * 1024 });
  const digest = createHash("sha256");
  let size = 0;
  let crc = 0;
  try {
    inflater.end(entry.coded);
    for await (const chunk of inflater) {
      checkDeadline();
      size += chunk.length;
      ensure(size <= entry.size, "INVALID_COMPRESSED_PART");
      digest.update(chunk);
      crc = crc32(chunk, crc);
    }
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    throw new ArtifactError("INVALID_COMPRESSED_PART");
  } finally {
    inflater.destroy();
  }
  ensure(size === entry.size && crc === entry.crc, "ZIP_CHECKSUM_MISMATCH");
  return digest.digest("hex");
}

export class OfficePackage {
  readonly #source: Buffer;
  readonly #parts = new Map<string, Part>();
  readonly #verified = new Map<string, VerifiedPart>();
  #office?: { format: OfficeFormat; mainPart: string };

  get source(): Buffer { return Buffer.from(this.#source); }
  get parts(): ReadonlyMap<string, Part> { return this.#parts; }
  get format(): OfficeFormat { return this.office().format; }
  get mainPart(): string { return this.office().mainPart; }

  constructor(source: Buffer, custody?: PackageCustody) {
    ensure(source.length <= ARTIFACT_LIMITS.bytes, "ARTIFACT_TOO_LARGE");
    ensure(!custody || custody.seal === packageCustody, "UNVERIFIED_OFFICE_PACKAGE");
    // A verified-copy archive was assembled here and has never been exposed.
    this.#source = custody?.kind === "verified-copy" ? source : Buffer.from(source);
    if (custody?.kind === "streaming") return;
    const verification = custody?.parts;
    for (const entry of zipEntries(this.#source)) {
      const previous = verification?.get(entry.name);
      // Reuse only a part copied from this package's private validated bytes.
      // Directory/local metadata is still independently parsed from the output.
      if (previous) ensure(entry.method === previous.method && entry.crc === previous.crc
        && entry.size === previous.size && entry.coded.equals(previous.coded), "UNTOUCHED_PART_CHANGED");
      this.install(entry, previous?.hash ?? verifyPart(entry));
    }
    this.checkOffice();
  }

  static async open(source: Buffer, checkDeadline = () => {}): Promise<OfficePackage> {
    const pkg = new OfficePackage(source, { seal: packageCustody, kind: "streaming" });
    for (const entry of zipEntries(pkg.#source)) {
      checkDeadline();
      const hash = entry.method === 8 && entry.size > 64 * 1024 && !entry.directory && !isXml(entry.name)
        ? await verifyStreamedPart(entry, checkDeadline)
        : verifyPart(entry);
      pkg.install(entry, hash);
    }
    checkDeadline();
    pkg.checkOffice();
    return pkg;
  }

  private install(entry: ZipEntry, hash: string) {
    if (entry.directory) return;
    this.#verified.set(entry.name, { ...entry, hash });
    this.#parts.set(entry.name, {
      name: entry.name, hash,
      get bytes() {
        const bytes = decodedBytes(entry);
        return entry.method === 0 ? Buffer.from(bytes) : bytes;
      },
    });
  }

  private office() {
    ensure(this.#office, "UNVERIFIED_OFFICE_PACKAGE");
    return this.#office;
  }

  private checkOffice() {
    const types = this.xml("[Content_Types].xml");
    ensure(types.local === "Types" && types.uri === NS.content, "INVALID_CONTENT_TYPES");
    const roots = this.relationships("").filter(r => r.type.endsWith("/officeDocument") && !r.external);
    const mainPart = roots[0]?.resolved;
    ensure(roots.length === 1 && mainPart, "INVALID_OFFICE_MAIN_RELATIONSHIP");
    const contentType = children(types, "Override", NS.content).find(n => n.attrs.PartName === "/" + mainPart)?.attrs.ContentType;
    const format = contentType && officeFormats.get(contentType);
    ensure(format, "UNSUPPORTED_OFFICE_FORMAT");
    ensure(this.#parts.has(mainPart), "MISSING_MAIN_PART");
    for (const name of this.#parts.keys()) {
      if (name.endsWith(".rels") && name !== "_rels/.rels") {
        this.relationships(posix.join(posix.dirname(posix.dirname(name)), posix.basename(name, ".rels")));
      }
    }
    this.#office = { format, mainPart };
  }

  xml(name: string, retain?: XmlRetention): XmlNode { return parseXml(this.text(name), retain); }
  text(name: string): string {
    const entry = this.#verified.get(name);
    ensure(entry, "MISSING_PACKAGE_PART");
    return decodeXml(decodedBytes(entry));
  }

  relationships(part: string): Relationship[] {
    const name = part ? posix.join(posix.dirname(part), "_rels", posix.basename(part) + ".rels") : "_rels/.rels";
    if (!this.#parts.has(name)) return [];
    const root = this.xml(name);
    ensure(root.local === "Relationships" && root.uri === NS.rels, "INVALID_RELATIONSHIPS");
    const ids = new Set<string>();
    return children(root, "Relationship", NS.rels).map(n => {
      const { Id: id, Type: type, Target: target, TargetMode: mode } = n.attrs;
      ensure(id && type && target && !ids.has(id), "INVALID_RELATIONSHIP");
      ids.add(id);
      ensure(mode === undefined || mode === "Internal" || mode === "External", "INVALID_RELATIONSHIP_MODE");
      const external = mode === "External";
      let resolved: string | null = null;
      if (!external) {
        ensure(!target.includes("\\") && !target.includes("%") && !target.includes("#") && !/^[a-z]+:/i.test(target), "UNSAFE_RELATIONSHIP");
        resolved = posix.normalize(target.startsWith("/") ? target.slice(1) : posix.join(posix.dirname(part), target));
        safePart(resolved);
        ensure(this.#parts.has(resolved), "DANGLING_RELATIONSHIP");
      }
      return { id, type, target, external, resolved };
    });
  }

  patch(replacements: ReadonlyMap<string, Buffer>, allowedParts: readonly string[]): Buffer {
    return this.withReplacements(replacements, allowedParts).source;
  }

  withReplacements(replacements: ReadonlyMap<string, Buffer>, allowedParts: readonly string[]): OfficePackage {
    ensure([...replacements.keys()].every(name => allowedParts.includes(name)), "UNDECLARED_PART_MUTATION");
    if ([...replacements].every(([name, bytes]) => {
      const part = this.#verified.get(name);
      return part && part.size === bytes.length && decodedBytes(part).equals(bytes);
    })) return this;
    const parts = new Map<string, ZipData>(this.#verified);
    const unchanged = new Map(this.#verified);
    let expanded = 0;
    for (const [name, part] of unchanged) if (!replacements.has(name)) expanded += part.size;
    for (const bytes of replacements.values()) expanded += bytes.length;
    ensure(expanded <= ARTIFACT_LIMITS.expandedBytes, "ZIP_EXPANSION_LIMIT");
    for (const [name, bytes] of replacements) {
      safePart(name);
      parts.set(name, encodeZipPart(bytes));
      unchanged.delete(name);
    }
    const output = writeZipEntries(parts);
    const checked = new OfficePackage(output, { seal: packageCustody, kind: "verified-copy", parts: unchanged });
    ensure(checked.format === this.format, "FORMAT_CHANGED");
    for (const [name, part] of unchanged) ensure(checked.#verified.get(name)?.hash === part.hash, "UNTOUCHED_PART_CHANGED");
    return checked;
  }
}

function encodeZipPart(bytes: Buffer): ZipData {
  const deflated = deflateRawSync(bytes);
  const useDeflate = bytes.length / Math.max(deflated.length, 1) <= ARTIFACT_LIMITS.ratio;
  return { method: useDeflate ? 8 : 0, crc: crc32(bytes), size: bytes.length, coded: useDeflate ? deflated : bytes };
}

export function writeZip(parts: ReadonlyMap<string, Buffer>): Buffer {
  // Enforce sizes before allocating compressed chunks.
  ensure(parts.size <= ARTIFACT_LIMITS.parts, "ZIP_PART_LIMIT");
  let expanded = 0;
  const encoded = new Map<string, ZipData>();
  for (const [name, bytes] of parts) {
    safePart(name);
    expanded += bytes.length;
    ensure(expanded <= ARTIFACT_LIMITS.expandedBytes, "ZIP_EXPANSION_LIMIT");
    encoded.set(name, encodeZipPart(bytes));
  }
  return writeZipEntries(encoded);
}

function writeZipEntries(parts: ReadonlyMap<string, ZipData>): Buffer {
  ensure(parts.size <= ARTIFACT_LIMITS.parts, "ZIP_PART_LIMIT");
  let offset = 0, centralSize = 0, expanded = 0;
  for (const [name, part] of parts) {
    const nameLength = Buffer.byteLength(name);
    offset += 30 + nameLength + part.coded.length;
    centralSize += 46 + nameLength;
    expanded += part.size;
    ensure(expanded <= ARTIFACT_LIMITS.expandedBytes, "ZIP_EXPANSION_LIMIT");
  }
  ensure(offset + centralSize + 22 <= ARTIFACT_LIMITS.bytes, "ARTIFACT_TOO_LARGE");
  const output = Buffer.alloc(offset + centralSize + 22);
  let local = 0, central = offset;
  for (const [name, part] of parts) {
    const nameLength = Buffer.byteLength(name);
    output.writeUInt32LE(0x04034b50, local);
    output.writeUInt16LE(20, local + 4);
    output.writeUInt16LE(0x800, local + 6);
    output.writeUInt16LE(part.method, local + 8);
    output.writeUInt32LE(part.crc, local + 14);
    output.writeUInt32LE(part.coded.length, local + 18);
    output.writeUInt32LE(part.size, local + 22);
    output.writeUInt16LE(nameLength, local + 26);
    output.write(name, local + 30, nameLength);
    part.coded.copy(output, local + 30 + nameLength);

    output.writeUInt32LE(0x02014b50, central);
    output.writeUInt16LE(20, central + 4);
    output.writeUInt16LE(20, central + 6);
    output.writeUInt16LE(0x800, central + 8);
    output.writeUInt16LE(part.method, central + 10);
    output.writeUInt32LE(part.crc, central + 16);
    output.writeUInt32LE(part.coded.length, central + 20);
    output.writeUInt32LE(part.size, central + 24);
    output.writeUInt16LE(nameLength, central + 28);
    output.writeUInt32LE(local, central + 42);
    output.write(name, central + 46, nameLength);
    local += 30 + nameLength + part.coded.length;
    central += 46 + nameLength;
  }
  output.writeUInt32LE(0x06054b50, central);
  output.writeUInt16LE(parts.size, central + 8);
  output.writeUInt16LE(parts.size, central + 10);
  output.writeUInt32LE(centralSize, central + 12);
  output.writeUInt32LE(offset, central + 16);
  return output;
}
export interface SemanticNode {id:string;part:string;path:string;kind:string;hash:string;data:Record<string,unknown>}
export interface SemanticIR {schema:string;kind:string;nodes:SemanticNode[];warnings:string[];opaqueParts:Record<string,string>;semanticHash:string}
export function node(part:string,n:XmlNode,kind:string,data:Record<string,unknown>,id=part+'#'+n.path):SemanticNode {return {id,part,path:n.path,kind,hash:semanticHash(data),data};}
/** Hash the exact historical canonical preimage without joining the IR's node strings. */
export function boundedSemanticHash(value: unknown): string {
  const hash = createHash("sha256");
  let size = 0;
  writeCanonical(value, text => {
    size += Buffer.byteLength(text);
    ensure(size <= ARTIFACT_LIMITS.irBytes, "IR_TOO_LARGE");
    hash.update(text);
  });
  return hash.digest("hex");
}

export function canonicalByteLength(value: unknown): number {
  let size = 0;
  writeCanonical(value, text => { size += Buffer.byteLength(text); });
  return size;
}

function writeCanonical(value: unknown, write: (chunk: string) => void): void {
  let pending = "";
  function append(text: string) {
    pending += text;
    if (pending.length >= 16_384) {
      write(pending);
      pending = "";
    }
  }
  function visit(item: unknown) {
    if (Array.isArray(item)) {
      append("[");
      for (let index = 0; index < item.length; index++) {
        if (index) append(",");
        if (index in item) visit(item[index]);
      }
      append("]");
    } else if (item && typeof item === "object") {
      const row = item as Record<string, unknown>;
      const keys = Object.keys(row).filter(key => row[key] !== undefined).sort();
      append("{");
      for (const [index, key] of keys.entries()) {
        if (index) append(",");
        append(JSON.stringify(key) + ":");
        visit(row[key]);
      }
      append("}");
    } else append(canonical(item));
  }
  visit(value);
  if (pending) write(pending);
}

export function finishIR(pkg:OfficePackage,schema:string,nodes:SemanticNode[],warnings:string[],interpreted:readonly string[]):SemanticIR {
  const visible = new Set(interpreted);
  const opaqueParts: Record<string, string> = Object.create(null);
  for (const [name, part] of pkg.parts) if (!visible.has(name)) opaqueParts[name] = part.hash;
  const result = { schema, kind: pkg.format, nodes, warnings: [...new Set(warnings)].sort(), opaqueParts };
  return { ...result, semanticHash: boundedSemanticHash(result) };
}
export interface SemanticChange {id:string;kind:string;before?:string;after?:string}
function alignedChanges(left: SemanticNode[], right: SemanticNode[]): Set<string> | undefined {
  if (left.length !== right.length) return;
  const changed = new Set<string>();
  for (let index = 0; index < left.length; index++) {
    const before = left[index]!, after = right[index]!;
    if (before.id !== after.id) return;
    if (before.hash !== after.hash) changed.add(before.id);
  }
  return changed;
}

export function diffIR(a: SemanticIR, b: SemanticIR): SemanticChange[] {
  const changed = alignedChanges(a.nodes, b.nodes);
  const left = new Map<string, SemanticNode>(), right = new Map<string, SemanticNode>();
  if (!changed || changed.size) {
    for (const node of a.nodes) if (!changed || changed.has(node.id)) left.set(node.id, node);
    for (const node of b.nodes) if (!changed || changed.has(node.id)) right.set(node.id, node);
  }
  const ids = changed ?? new Set([...left.keys(), ...right.keys()]);
  const out: SemanticChange[] = [];
  for (const id of [...ids].sort()) {
    const before = left.get(id), after = right.get(id);
    if (before?.hash === after?.hash) continue;
    let kind = !before ? "added" : !after ? "removed" : "modified";
    if (before?.kind === "cell" && after) {
      kind = before.data.formula !== after.data.formula ? "formula-change"
        : before.data.value !== after.data.value ? "value-change"
        : before.data.cached !== after.data.cached ? "cached-value-change" : "format-only";
    }
    out.push({ id, kind, before: before?.hash, after: after?.hash });
  }
  for (const id of [...new Set([...Object.keys(a.opaqueParts), ...Object.keys(b.opaqueParts)])].sort()) {
    if (a.opaqueParts[id] !== b.opaqueParts[id]) out.push({ id, kind: "OPAQUE_PART_CHANGED", before: a.opaqueParts[id], after: b.opaqueParts[id] });
  }
  return out;
}
