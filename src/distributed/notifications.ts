import { entrega, log } from './telemetry';
import { FastifyInstance } from 'fastify';
import nodemailer from 'nodemailer';
import { Bus } from './bus';
import { Evento, Store } from './store';

interface Observador { canal: string; notificar(evento: Evento): Promise<void> }
class ObservadorLog implements Observador {
  readonly canal = 'LOG';
  async notificar(evento: Evento): Promise<void> { log.info({ evento: evento.tipo, evento_id: evento.id, agregado_id: evento.agregadoId }, 'Alerta recebido'); }
}
class ObservadorEmail implements Observador {
  readonly canal = 'EMAIL';
  private readonly transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT ?? 587), secure: process.env.SMTP_SECURE === 'true',
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
    connectionTimeout: 5000, socketTimeout: 10000
  });
  async notificar(evento: Evento): Promise<void> {
    await this.transport.sendMail({ from: process.env.SMTP_FROM, to: process.env.NOTIFICATION_EMAIL,
      messageId: `<${evento.id}@cinebridge.local>`, subject: `Cinebridge: ${evento.tipo}`, text: JSON.stringify(evento, null, 2) });
  }
}
export async function notificacoes(app: FastifyInstance, store: Store, bus: Bus): Promise<void> {
  const observadores: Observador[] = [new ObservadorLog()];
  if (process.env.SMTP_HOST && process.env.NOTIFICATION_EMAIL) observadores.push(new ObservadorEmail());
  app.get('/notificacoes', async () => store.list());
  for (const fila of ['eventos-projetos', 'eventos-recomendacoes', 'eventos-convites']) {
    await bus.consume(fila, async dados => {
      const evento = dados as Evento;
      if (!evento.id || !evento.tipo) throw new Error('Evento inválido');
      const entregue = await store.tx(async c => {
        const inserted = await c.query('INSERT INTO inbox(id) VALUES($1) ON CONFLICT DO NOTHING RETURNING id', [evento.id]);
        if (!inserted.rowCount) return false;
        for (const observer of observadores) {
          try { await observer.notificar(evento); entrega.labels(observer.canal, 'ok').inc(); }
          catch (err) { entrega.labels(observer.canal, 'erro').inc(); throw err; }
        }
        await store.put(evento.id, { id: evento.id, tipo: evento.tipo, agregadoId: evento.agregadoId, mensagem: `Alerta: ${evento.tipo}`, evento,
          canais: process.env.SMTP_HOST && process.env.NOTIFICATION_EMAIL ? ['INTERNA', 'EMAIL'] : ['INTERNA', 'LOG'], status: 'ENVIADA', criadoEm: new Date().toISOString() }, c);
        return true;
      }).catch(err => { entrega.labels('INTERNA', 'erro').inc(); throw err; });
      if (entregue) entrega.labels('INTERNA', 'ok').inc();
    });
  }
}
