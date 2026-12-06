import {AsyncLocalStorage} from "node:async_hooks";
import {writeFileSync} from "node:fs";
import {Server} from "node:http";
import pg from "pg";

interface Trace {
  operation: string;
  started: number;
  status?: number;
  httpMs?: number;
  queries: Array<{name: string; begin: number; end: number}>;
}
const traces: Trace[] = [];
const request = new AsyncLocalStorage<Trace>();
const commands = [
  ["ip_or_tenant_rate", "api_rate_limits"], ["identity", "resolve_authenticated_identity"],
  ["runtime", "product_runtime_authority"], ["lease_policy", "compute_resource_policies"],
  ["lease_receipt", "compute_resource_leases"], ["tenant_fence", "v3-material-cut"],
  ["owner_locks", "wants_write"], ["scope_rights", "integration_source_scopes"],
  ["authority_state", "authority_states"], ["authorities", "employee_role_assignments"],
  ["grants", "role_authority_grants"], ["app", "x3_applications"], ["consents", "_consents"],
  ["learning_rights", "x5_training_rights"], ["work_cut", "current_work_input_id"],
  ["compilation", "x5_compilations"], ["event", "x5_events"], ["job", "finnor_os.jobs"],
] as const;
function name(text: string) {
  return commands.find(([, term]) => text.includes(term))?.[0] ??
    (/^\s*(BEGIN|COMMIT|ROLLBACK|SHOW|SET)\b/i.exec(text)?.[1] ?? (/set_config\(/.test(text)?"context":"other"));
}
const emit = Server.prototype.emit;
Server.prototype.emit = function(event: string, ...args: any[]) {
  const http = event === "request" && /^\/api\/company-brain\/((?:identification|learning)-(?:consent|submit))$/.exec(args[0]?.url ?? "");
  if (!http) return Reflect.apply(emit, this, [event, ...args]);
  const trace: Trace = {operation: http[1]!, started: performance.now(), queries: []};
  traces.push(trace);
  args[1].on("finish", () => { trace.status = args[1].statusCode; trace.httpMs = performance.now()-trace.started; });
  return request.run(trace, () => Reflect.apply(emit, this, [event, ...args]));
};
const realQuery = pg.Client.prototype.query;
(pg.Client.prototype as any).query = function(...args: any[]) {
  const trace = request.getStore();
  if (!trace) return (realQuery as any).apply(this, args);
  const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
  const begin = performance.now();
  const ended = () => trace.queries.push({name:name(String(sql)),begin:begin-trace.started,end:performance.now()-trace.started});
  const callback = args.at(-1);
  if (typeof callback === "function") {
    args[args.length-1] = (...args:any[])=>{ended();return callback(...args);};
    return (realQuery as any).apply(this,args);
  }
  return (realQuery as any).apply(this,args).finally(ended);
};
process.once("beforeExit", () => writeFileSync(process.env.MATERIAL_LOCAL_TRACE!, JSON.stringify(traces)));
