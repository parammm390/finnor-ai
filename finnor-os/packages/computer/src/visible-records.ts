import type { Page } from "playwright-core";
import { etaLabel, targetRows, type InvoiceField } from "./read-proof";
import { redactComputerValue } from "./redaction";

/** Preserve visible record boundaries before redacting or applying the model
 * window. If the scan ceiling or one target row exceeds budget, refuse proof. */
export async function visibleRecords(page: Page, identifier?: string, invoice?: InvoiceField) {
  const scan = await page.locator("body").evaluate((body, { target, label, invoice }) => {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const records: string[] = [];
    const cells = new Map<HTMLTableCellElement, string[]>();
    const tableRows = new Map<number, HTMLTableRowElement>();
    let last: Element | null = null, visited = 0, chars = 0;
    while (walker.nextNode()) {
      const text = walker.currentNode;
      const parent = text.parentElement;
      const value = text.textContent?.trim();
      if (++visited > 20000 || chars > 250000) return { records, truncated: true };
      if (!parent || !value || parent.closest("input,textarea,select,[contenteditable],script,style,noscript,template,[hidden],[aria-hidden=true]")) continue;
      if (!parent.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      if (range.getClientRects().length === 0) continue;
      const block = parent.closest("tr,[role=row]") ?? parent.closest("li,p,div,article,section,main,dt,dd,header,footer,h1,h2,h3") ?? parent;
      chars += value.length;
      if (chars > 250000) return { records, truncated: true };
      if (last === block) records[records.length - 1] += " " + value;
      else records.push(value);
      if (target && block instanceof HTMLTableRowElement) {
        const cell = parent.closest("th,td");
        if (cell instanceof HTMLTableCellElement && cell.parentElement === block) {
          if (!cells.has(cell)) cells.set(cell, []);
          cells.get(cell)!.push(value);
        }
        if (block.closest("table")?.tHead) tableRows.set(records.length - 1, block);
      }
      last = block;
    }
    // With column headings, a date next to the identifier could be an
    // invoice, dispatch or delivery date. Only project a named column
    // from a rectangular table. Keep unbound matches in the ambiguity set.
    const eta = new RegExp("^" + label + "$", "i");
    const checked = new Map<HTMLTableElement, boolean>();
    for (const [index, row] of tableRows) {
      if (!target || !records[index]!.includes(target)) continue;
      records[index] = "Unbound table row | " + records[index];
      const table = row.closest("table")!;
      const head = table.tHead!;
      if (head.rows.length !== 1 || row.parentElement?.tagName !== "TBODY") continue;
      if (!checked.has(table)) checked.set(table, !table.querySelector("table,[headers],[rowspan],[colspan],input,textarea,select,[contenteditable],[hidden],[aria-hidden=true]"));
      if (!checked.get(table)) continue;
      const headers = Array.from(head.rows[0]!.cells), data = Array.from(row.cells);
      if (headers.length !== data.length || headers.length > 64 || headers.some(cell => cell.tagName !== "TH")) continue;
      if ([...headers, ...data].some(cell => !cell.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})
          || !cell.getClientRects().length || cell.innerText.trim().replace(/\s+/g, " ") !== (cells.get(cell) ?? []).join(" ").replace(/\s+/g, " "))) continue;
      const names = headers.map(cell => cell.innerText.trim().replace(/\s+/g, " "));
      if (invoice) {
        const identifiers = names.flatMap((name, i) => /^invoice(?: (?:id|number|no\.?|#))?$/i.test(name) ? [i] : []);
        const fields = names.flatMap((name, i) => name.toLowerCase() === invoice ? [i] : []);
        if (identifiers.length !== 1 || fields.length !== 1 || data[identifiers[0]!]!.innerText.trim() !== target) continue;
        const value = data[fields[0]!]!.innerText.trim();
        if (!value || /[\r\n]/.test(value) || value.length > 64) continue;
        records[index] = "Invoice " + target + " " + invoice + ": " + value;
        continue;
      }
      const ids = names.flatMap((name, i) => /^(?:order|shipment|record)(?: (?:id|number|no\.?|#))?$/i.test(name) ? [i] : []);
      const dates = names.flatMap((name, i) => eta.test(name) ? [i] : []);
      if (ids.length !== 1 || dates.length !== 1 || data[ids[0]!]!.innerText.trim() !== target) continue;
      const value = data[dates[0]!]!.innerText.trim().replace(/\s+/g, " ");
      records[index] = target + " " + names[dates[0]!] + " " + value;
    }
    return { records, truncated:false };
  }, {target:identifier, label:etaLabel, invoice});
  const body = scan.records.join("\n");
  const matches = identifier ? targetRows(body, identifier) : [];
  const excerpt = matches.length ? matches.join("\n") : body;
  const text = String(redactComputerValue(excerpt));
  return { text, truncated: scan.truncated || excerpt.length > 4000 || text !== excerpt };
}

// Only an explicitly enabled, visible, unambiguous text row may become an
// image input. No full-page screenshot, form, embedded frame or page storage.
export async function targetImage(page: Page, target:string, expected:string): Promise<Uint8Array | undefined> {
  if (!target || !expected || expected.includes("\n") || expected.length > 500 ||
    /password|sign in|verification code|one.time|token|secret|@|\d{12}/i.test(expected)) return;
  const locator = page.locator("tr,[role=row],p,li").filter({hasText:target, visible:true});
  if (await locator.count() !== 1) return;
  const url = page.url();
  const check = () => locator.evaluate((node, text) => {
    const rect = node.getBoundingClientRect();
    if (rect.width > 1024 || rect.height > 160 || rect.width < 1 || rect.height < 1 ||
      rect.top < 0 || rect.left < 0 || rect.right > innerWidth || rect.bottom > innerHeight ||
      node.closest("form,[contenteditable],[hidden],[aria-hidden=true]") ||
      (node as HTMLElement).innerText.trim().replace(/\s+/g," ") !== text) return false;
    for (const child of [node, ...Array.from(node.querySelectorAll("*"))]) {
      if (!child.matches("tr,td,th,p,li,span,strong,em,b,i,div") ||
          getComputedStyle(child).backgroundImage !== "none" ||
          ["::before", "::after"].some(pseudo => !["none", "normal"].includes(getComputedStyle(child, pseudo).content)) ||
          !child.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})) return false;
    }
    // A screenshot also captures overlapping siblings, even with pointer
    // events disabled. Refuse the image if a different element covers it.
    const all = document.getElementsByTagName("*");
    if (all.length > 5000) return false;
    for (const other of Array.from(all)) {
      if (other.contains(node) || node.contains(other)) continue;
      const r = other.getBoundingClientRect();
      if (r.left < rect.right && r.right > rect.left && r.top < rect.bottom && r.bottom > rect.top) return false;
    }
    return true;
  }, expected);
  if (!await check()) return;
  const png = await locator.screenshot({type:"png", scale:"css", timeout:1500, animations:"disabled"});
  if (png.length <= 196608 && page.url() === url && await check()) return png;
}
