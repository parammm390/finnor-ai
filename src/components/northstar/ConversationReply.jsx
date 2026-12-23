import {
  ChartPie,
  FolderOpen,
  ClipboardList,
  Network,
  FileCheck2,
  BookOpen,
  ScanLine,
  ListChecks,
  Layers,
} from "lucide-react";
import { helpRoutes } from "./conversation.mjs";
const icons = {
  ledger: ChartPie,
  records: FolderOpen,
  diligence: ClipboardList,
  dependencies: Network,
  closing: FileCheck2,
  memo: BookOpen,
  custom: ScanLine,
  work: ListChecks,
  bots: Layers,
};
export function ConversationReply({ answer, active, inspect }) {
  return (
    <div className="ctHelp">
      <p>{answer.lead}</p>
      {!!answer.items.length && (
        <nav aria-label="What Centropy can do">
          {answer.items.map(({ id, title, detail }) => {
            const Icon = icons[id];
            if (!Icon || !Object.hasOwn(helpRoutes, id)) return null;
            const content = (
              <>
                <Icon aria-hidden="true" />
                <span>
                  <b>{title}</b>
                  <span>{detail}</span>
                </span>
              </>
            );
            return inspect && helpRoutes[id] === "#bot/" + active ? (
              <button key={id} type="button" onClick={inspect}>
                {content}
              </button>
            ) : (
              <a key={id} href={helpRoutes[id]}>
                {content}
              </a>
            );
          })}
        </nav>
      )}
      {answer.note && <small>{answer.note}</small>}
    </div>
  );
}
