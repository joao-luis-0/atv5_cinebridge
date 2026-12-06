import { request } from 'http';
import { readdir, readFile, rename, stat, writeFile } from 'fs/promises';
import { join } from 'path';
import Fastify from 'fastify';
import { Counter, Gauge } from 'prom-client';
import { Bus } from './bus';
import { configQueue, initial, Policy } from './policy';
import { instrumentar, log, registry } from './telemetry';

const roles = ['cinebridge-api', 'cinebridge-profissionais', 'cinebridge-projetos', 'cinebridge-notificacoes'];
const project = process.env.DOCKER_PROJECT ?? 'cinebridge';
const statePath = '/state/governanca.json';
const cpu = new Gauge({ name: 'cinebridge_container_cpu_percent', help: 'CPU em porcentagem de um núcleo', labelNames: ['service','container'], registers: [registry] });
const memory = new Gauge({ name: 'cinebridge_container_memory_bytes', help: 'Memória usada', labelNames: ['service','container'], registers: [registry] });
const changes = new Counter({ name: 'cinebridge_governanca_mudancas_total', help: 'Mudanças publicadas ou executadas', labelNames: ['acao'], registers: [registry] });
const ttl = new Gauge({ name: 'cinebridge_governanca_cache_ttl_seconds', help: 'TTL solicitado', registers: [registry] });
const fast = new Gauge({ name: 'cinebridge_governanca_rapido', help: 'Estratégia rápida solicitada', registers: [registry] });
const sampling = new Gauge({ name: 'cinebridge_governanca_trace_sampling_ratio', help: 'Fração de novos traces amostrados', registers: [registry] });
const traceBytes = new Gauge({ name: 'cinebridge_trace_storage_bytes', help: 'Bytes no volume de rastreamento', registers: [registry] });
interface State { policy: Policy; since: Record<string, number>; cooldown: Record<string, number> }
interface Container { Id: string; Names: string[]; Labels: Record<string,string>; State: string }
interface Inspect { Config: { Image: string; Env: string[]; Cmd: string[]; Entrypoint: string[]; User: string; WorkingDir: string }; HostConfig: { LogConfig: unknown }; Mounts: Array<{ Type: string; Name?: string; Destination: string }>; NetworkSettings: { Networks: Record<string,unknown> } }
interface Stats { cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage: number; online_cpus: number }; memory_stats: { usage?: number; stats?: { inactive_file?: number } } }
function docker<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: '/var/run/docker.sock', path, method, headers: body ? { 'Content-Type': 'application/json' } : {} }, res => {
      let data = '';
      res.setEncoding('utf8').on('data', chunk => { data += chunk; }).on('end', () => {
        if ((res.statusCode ?? 500) >= 400) return reject(new Error(`Docker ${method} ${path}: ${res.statusCode}`));
        try { resolve(data ? JSON.parse(data) : undefined); } catch (e) { reject(e); }
      }).on('error', reject);
    });
    req.setTimeout(method === 'POST' && path.includes('/stop?') ? 40000 : 12000, () => req.destroy(new Error('Timeout Docker')));
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
async function query(expression: string): Promise<number | undefined> {
  const url = new URL('http://prometheus:9090/api/v1/query');
  url.searchParams.set('query', expression);
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Prometheus retornou HTTP ${response.status}`);
  const json = await response.json() as { data: { result: Array<{ value: [number,string] }> } };
  const result = Number(json.data.result[0]?.value[1]);
  return Number.isFinite(result) ? result : undefined;
}
export function sustentado(state: State, key: string, condition: boolean, ms: number, now = Date.now()): boolean {
  if (!condition) { delete state.since[key]; return false; }
  state.since[key] ??= now;
  return now - state.since[key] >= ms;
}
async function size(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    try { total += entry.isDirectory() ? await size(path) : entry.isFile() ? (await stat(path)).size : 0; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return total;
}
function scaleLabels(role: string) {
  return { 'cinebridge.observavel': 'true', 'cinebridge.servico': role, 'cinebridge.replica': project };
}
async function scale(role: string, own: Container[], up: boolean): Promise<void> {
  const extras = own.filter(c => c.Labels['cinebridge.replica'] === project);
  if (!up) {
    for (const c of extras) {
      if (c.State === 'running') await docker(`/containers/${c.Id}/stop?t=30`, 'POST');
      await docker(`/containers/${c.Id}`, 'DELETE');
      log.info({ role, container: c.Id }, 'Réplica removida');
      changes.labels('reduzir').inc();
    }
    return;
  }
  if (extras.length) {
    if (extras[0].State === 'exited' || extras[0].State === 'created') await docker(`/containers/${extras[0].Id}/start`, 'POST');
    return;
  }
  const base = own.find(c => c.Labels['com.docker.compose.project'] === project && c.Labels['com.docker.compose.service'] === role && c.State === 'running');
  if (!base) return;
  const { Config, HostConfig, Mounts, NetworkSettings } = await docker<Inspect>(`/containers/${base.Id}/json`);
  const network = 'cinebridge-net';
  if (!(network in NetworkSettings.Networks)) return;
  const stateVolume = Mounts.find(m => m.Type === 'volume' && m.Destination === '/state')?.Name;
  const result = await docker<{ Id: string }>(`/containers/create?name=${role}-extra`, 'POST', {
    Image: Config.Image, Env: Config.Env, Cmd: Config.Cmd, Entrypoint: Config.Entrypoint, User: Config.User, WorkingDir: Config.WorkingDir,
    Labels: scaleLabels(role),
    HostConfig: { NetworkMode: network, LogConfig: HostConfig.LogConfig, Init: true, Binds: stateVolume ? [stateVolume + ':/state:ro'] : [] },
    NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [role] } } }
  });
  await docker(`/containers/${result.Id}/start`, 'POST');
  log.info({ role, container: result.Id }, 'Réplica criada');
  changes.labels('escalar').inc();
}
async function containers(previous: Map<string, Stats>, state: State): Promise<void> {
  const all = await docker<Container[]>('/containers/json?all=true');
  const own = all.filter(c => c.Labels['com.docker.compose.project'] === project || c.Labels['cinebridge.replica'] === project);
  const active = new Set(own.filter(c => c.State === 'running').map(c => c.Id));
  for (const id of previous.keys()) if (!active.has(id)) previous.delete(id);
  cpu.reset(); memory.reset();
  await Promise.all(own.filter(c => active.has(c.Id)).map(async c => {
    try {
      const next = await docker<Stats>(`/containers/${c.Id}/stats?stream=false&one-shot=true`);
      const old = previous.get(c.Id);
      previous.set(c.Id, next);
      const labels = [c.Labels['cinebridge.servico'] ?? c.Labels['com.docker.compose.service'] ?? 'outros', c.Names[0]?.slice(1) ?? c.Id];
      if (next.memory_stats.usage !== undefined) memory.labels(...labels).set(Math.max(0, next.memory_stats.usage - (next.memory_stats.stats?.inactive_file ?? 0)));
      if (!old) return;
      const elapsed = next.cpu_stats.system_cpu_usage - old.cpu_stats.system_cpu_usage;
      const used = next.cpu_stats.cpu_usage.total_usage - old.cpu_stats.cpu_usage.total_usage;
      if (elapsed > 0 && used >= 0) cpu.labels(...labels).set(100 * used / elapsed * (next.cpu_stats.online_cpus || 1));
    } catch (err) { log.warn({ err, container: c.Id }, 'Falha na leitura de stats'); }
  }));
  if (process.env.SCALE_ENABLED === '0') return;
  for (const role of roles) {
    const value = await query(`avg(cinebridge_container_cpu_percent{service="${role}"})`);
    const high = sustentado(state, role, value !== undefined && value > 70, Number(process.env.GOV_CPU_WINDOW_SECONDS ?? 600) * 1000);
    const low = sustentado(state, role + ':baixo', value !== undefined && value < 30, 60_000);
    if ((high || low) && Date.now() >= (state.cooldown[role] ?? 0)) {
      await scale(role, own.filter(c => c.Labels['cinebridge.servico'] === role), high);
      state.cooldown[role] = Date.now() + 60_000;
    }
  }
}
async function policy(bus: Bus, state: State): Promise<void> {
  const [latency, count, hit] = await Promise.all([
    query('sum(rate(cinebridge_algoritmo_seconds_sum{estrategia!="ORCAMENTO_REDUZIDO"}[1m])) / sum(rate(cinebridge_algoritmo_seconds_count{estrategia!="ORCAMENTO_REDUZIDO"}[1m]))'),
    query('sum(increase(cinebridge_cache_total[5m]))'),
    query('sum(increase(cinebridge_cache_total{resultado="hit"}[5m]))')
  ]);
  const next = { ...state.policy };
  const latencyHigh = latency !== undefined && latency > Number(process.env.GOV_LATENCY_SECONDS ?? 2);
  if (!next.rapido && sustentado(state, 'latencia', latencyHigh, Number(process.env.GOV_LATENCY_WINDOW_SECONDS ?? 300) * 1000)) next.rapido = true;
  if ((count ?? 0) >= 5 && Date.now() >= (state.cooldown.cache ?? 0)) {
    const ratio = (hit ?? 0) / (count ?? 1);
    if (ratio < .3) next.ttl = Math.min(300_000, next.ttl + 30_000);
    if (ratio > .8) next.ttl = Math.max(15_000, next.ttl - 15_000);
  }
  if (next.ttl === state.policy.ttl && next.rapido === state.policy.rapido) return;
  next.version = Math.max(Date.now(), next.version + 1);
  await bus.publish(configQueue, next);
  log.info({ anterior: state.policy, nova: next, latency, count, hit }, 'Auditoria de mudança automática');
  if (next.ttl !== state.policy.ttl) { changes.labels('cache').inc(); state.cooldown.cache = Date.now() + 120_000; }
  if (next.rapido !== state.policy.rapido) changes.labels('estrategia').inc();
  state.policy = next;
}
async function main(): Promise<void> {
  const bus = new Bus();
  await bus.init();
  const app = Fastify();
  instrumentar(app);
  await app.listen({ host: '0.0.0.0', port: 3004 });
  const state = await readFile(statePath, 'utf8').then(s => JSON.parse(s) as State).catch(e => {
    if (e.code !== 'ENOENT') throw e;
    return { policy: initial, cooldown: {}, since: {} } as State;
  });
  state.since = {};
  const previous = new Map<string, Stats>();
  let ultimoRate: string | undefined;
  const cycle = async () => {
    for (const [task, run] of Object.entries({
      containers: () => containers(previous, state),
      policy: () => policy(bus, state),
      storage: async () => {
        const bytes = await size('/badger');
        traceBytes.set(bytes);
        const rate = bytes > Number(process.env.TRACE_PRESSURE_BYTES ?? 536870912) ? '0.1' : '1';
        if (rate !== ultimoRate) {
          await writeFile('/state/trace-rate.tmp', rate);
          await rename('/state/trace-rate.tmp', '/state/trace-rate');
          if (ultimoRate !== undefined) changes.labels('amostragem').inc();
          ultimoRate = rate;
          log.info({ bytes, rate: Number(rate) }, 'Auditoria de amostragem de traces');
        }
        sampling.set(Number(rate));
      }
    })) {
      try { await run(); } catch (err) { log.warn({ err, task }, 'Falha no ciclo de governança'); }
    }
    ttl.set(state.policy.ttl / 1000); fast.set(Number(state.policy.rapido));
    await writeFile(statePath + '.tmp', JSON.stringify(state));
    await rename(statePath + '.tmp', statePath);
  };
  const loop = async () => {
    try { await cycle(); } catch (err) { log.error({ err }, 'Falha ao salvar estado de governança'); }
    setTimeout(() => void loop(), Math.max(5, Number(process.env.GOV_POLL_SECONDS ?? 15)) * 1000);
  };
  await loop();
}
if (require.main === module) void main().catch(err => { log.fatal({ err }, 'Falha na governança'); process.exit(1); });
