import { q } from './db.js';
import { snapshot } from './events.js';
import { assertCanSee } from './orders.js';
import config from './config.js';

const minutesSince = (d) => (d ? (Date.now() - new Date(d)) / 60000 : 0);

// Delay reasons come from rules over timestamps, never from the model.
export function classifyDelay(o) {
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return 'NOT_ACTIVE';
  if (o.payment_status === 'PENDING' && minutesSince(o.created_at) > 3) return 'AWAITING_PAYMENT';
  if (o.status === 'PLACED' && minutesSince(o.created_at) > 5) return 'RESTAURANT_SLOW_TO_ACCEPT';
  if (o.status === 'ACCEPTED' && minutesSince(o.accepted_at) > 20) return 'KITCHEN_DELAY';
  if (o.status === 'READY' && !o.rider_id && minutesSince(o.ready_at) > 2) return 'NO_RIDER_AVAILABLE';
  if (o.status === 'READY' && o.rider_id && minutesSince(o.assigned_at) > 10) return 'RIDER_SLOW_TO_PICK_UP';
  if (o.status === 'PICKED_UP' && minutesSince(o.picked_up_at) > 30) return 'SLOW_DELIVERY';
  return 'ON_TIME';
}

// The only tool: reads the real order, with the caller's own permissions.
async function getOrderStatus(user, orderId) {
  const [o] = await q('SELECT * FROM orders WHERE id=$1', [orderId]);
  assertCanSee(o, user);
  const { rider_location, eta_minutes } = await snapshot(o);
  return { order_id: o.id, status: o.status, payment_status: o.payment_status, rider_assigned: !!o.rider_id,
    rider_location, eta_minutes, delay_reason: classifyDelay(o), minutes_since_order: Math.round(minutesSince(o.created_at)) };
}

const STATUS_TEXT = { PLACED: 'placed and waiting for the restaurant', ACCEPTED: 'being prepared',
  READY: 'ready at the restaurant', PICKED_UP: 'on the way to you', DELIVERED: 'delivered', CANCELLED: 'cancelled' };
const REASON_TEXT = { AWAITING_PAYMENT: 'payment has not been confirmed', RESTAURANT_SLOW_TO_ACCEPT: 'the restaurant has not accepted it yet',
  KITCHEN_DELAY: 'the kitchen is taking longer than usual', NO_RIDER_AVAILABLE: 'no rider has accepted it yet',
  RIDER_SLOW_TO_PICK_UP: 'the rider has not picked it up yet', SLOW_DELIVERY: 'the delivery is taking longer than usual' };

// Plain answer built only from the tool result. Used when there is no model, or it fails.
const template = (d) => [`Your order is ${STATUS_TEXT[d.status]} (status ${d.status}).`,
  REASON_TEXT[d.delay_reason] ? `It is delayed because ${REASON_TEXT[d.delay_reason]}.` : '',
  d.eta_minutes != null ? `Estimated arrival in about ${d.eta_minutes} minutes.` : ''].filter(Boolean).join(' ');

async function askModel(user, orderId, question) {
  const tools = [{ name: 'get_order_status', description: 'Real current data for the customer order.',
    input_schema: { type: 'object', properties: {} } }];
  const messages = [{ role: 'user', content: question }];
  let data;
  for (let turn = 0; turn < 3; turn++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: config.llmModel, max_tokens: 1000, tools, messages,
        tool_choice: turn === 0 ? { type: 'tool', name: 'get_order_status' } : { type: 'auto' },
        system: 'You are food delivery support. Answer in 2 short sentences using only the tool result. State the status in capitals exactly as given. Never guess.' }),
    });
    if (!res.ok) throw new Error(`LLM ${res.status}`);
    const reply = await res.json();
    const call = reply.content.find((c) => c.type === 'tool_use');
    if (!call) return { data, text: reply.content.filter((c) => c.type === 'text').map((c) => c.text).join('') };
    data = await getOrderStatus(user, orderId); // the id comes from the request, not from the model
    messages.push({ role: 'assistant', content: reply.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(data) }] });
  }
  throw new Error('No answer');
}

export async function ask(user, body) {
  const question = body.question;
  let orderId = body.order_id;
  if (!orderId) {
    const [latest] = await q('SELECT id FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1', [user.sub]);
    if (!latest) return { answer: 'You have no orders yet.', status: null, source: 'template' };
    orderId = latest.id;
  }
  const data = await getOrderStatus(user, orderId);
  let answer = template(data), source = 'template';
  if (config.anthropicKey) {
    try {
      const { text } = await askModel(user, orderId, question);
      // Reject any reply that names a status other than the real one.
      const wrong = Object.keys(STATUS_TEXT).some((s) => s !== data.status && new RegExp(`\\b${s}\\b`).test(text));
      if (text.includes(data.status) && !wrong) { answer = text; source = 'llm'; }
    } catch (err) { console.error('support:', err.message); }
  }
  return { answer, order_id: orderId, status: data.status, delay_reason: data.delay_reason, eta_minutes: data.eta_minutes, source };
}

export async function opsDelays() {
  const rows = await q("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 500");
  return rows.map((o) => ({ order_id: o.id, status: o.status, delay_reason: classifyDelay(o) })).filter((r) => r.delay_reason !== 'ON_TIME');
}
