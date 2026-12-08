// Minimal, zero-dependency, deterministic agent-fun/replay/v2 protocol runner for Node 22+.

export const PROTOCOL_ID = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS_DENOM = 10_000n;
const MAX_IN_LINE_BYTES = 1_048_576;
const MAX_OUT_LINE_BYTES = 65_536;

export interface HelloMsg {
  type: 'hello';
  protocol: string;
  seed: string;
  universe: {
    program: string;
    quote: string;
    mayhem: string;
    exclude_cashback: boolean;
    sample: { hash: string; modulus: number; residue: number };
  };
  capital: { lamports: string };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: string;
    priority_fee_lamports: string;
    failed_tx_bps: number;
  };
}

export interface CreateEvent {
  event: 'CreateEvent';
  name: string;
  symbol: string;
  uri: string;
  mint: string;
  bonding_curve: string;
  user: string;
  creator: string;
  timestamp: string;
  virtual_token_reserves: string;
  virtual_sol_reserves: string;
  real_token_reserves: string;
  token_total_supply: string;
  token_program: string;
  is_mayhem_mode: boolean;
  is_cashback_enabled: boolean;
  quote_mint: string;
  virtual_quote_reserves: string;
  creator_fee_bps: string;
  is_holder_reward: boolean;
  depth: number;
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
}

export interface TradeEvent {
  event: 'TradeEvent';
  mint: string;
  sol_amount: string;
  token_amount: string;
  is_buy: boolean;
  user: string;
  timestamp: string;
  virtual_sol_reserves: string;
  virtual_token_reserves: string;
  real_sol_reserves: string;
  real_token_reserves: string;
  fee_recipient: string;
  fee_basis_points: string;
  fee: string;
  creator: string;
  creator_fee_basis_points: string;
  creator_fee: string;
  ix_name: string;
  quote_mint: string;
  quote_amount: string;
  virtual_quote_reserves: string;
  real_quote_reserves: string;
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
}

export interface CompleteEvent {
  event: 'CompleteEvent';
  user: string;
  mint: string;
  bonding_curve: string;
  timestamp: string;
  quote_mint: string;
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
}

export type ReplayEvent = CreateEvent | TradeEvent | CompleteEvent;

export interface MarkRecord {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

export interface FillRecord {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: string;
  token_amount: string;
  fee_lamports: string;
  tx_fee_lamports: string;
  fee_fallback: boolean;
}

export interface PositionRecord {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

export interface AccountSnapshot {
  cash_lamports: string;
  positions: PositionRecord[];
}

export interface BatchMsg {
  type: 'batch';
  seq: number;
  slot: number;
  events: ReplayEvent[];
  marks: MarkRecord[];
  fills: FillRecord[];
  account: AccountSnapshot;
}

export interface DoneMsg {
  type: 'done';
  seq: number;
  reason: 'end_of_data' | 'aborted';
  account: AccountSnapshot;
}

export interface BuyWireOrder {
  side: 'buy';
  client_id: string;
  mint: string;
  quote_lamports: string;
  max_slippage_bps: number;
}

export interface SellWireOrder {
  side: 'sell';
  client_id: string;
  mint: string;
  token_amount: string;
  max_slippage_bps: number;
}

export type WireOrder = BuyWireOrder | SellWireOrder;

export interface OrderDraft {
  side: 'buy' | 'sell';
  mint: string;
  amount: bigint;
  max_slippage_bps: number;
}

export interface PendingEntry {
  order: WireOrder;
  decidedSlot: number;
}

export interface HoldingEntry {
  tokens: bigint;
  costLamports: bigint;
}

export interface RunnerCallbacks {
  onHello(hello: HelloMsg): void;
  onBatch(batch: BatchMsg, ctx: EngineContext): OrderDraft[];
  onDone?(done: DoneMsg): void;
}

export class EngineContext {
  readonly hello: HelloMsg;
  readonly txFeeLamports: bigint;
  cashLamports: bigint;
  readonly positions = new Map<string, HoldingEntry>();
  readonly pending = new Map<string, PendingEntry>();
  private nextId = 1;

  constructor(hello: HelloMsg) {
    this.hello = hello;
    this.txFeeLamports =
      BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
    this.cashLamports = BigInt(hello.capital.lamports);
  }

  ingestBatch(batch: BatchMsg): void {
    for (const fill of batch.fills) {
      this.pending.delete(fill.client_id);
    }
    this.cashLamports = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const pos of batch.account.positions) {
      const tokens = BigInt(pos.token_amount);
      if (tokens > 0n) {
        this.positions.set(pos.mint, {
          tokens,
          costLamports: BigInt(pos.cost_lamports),
        });
      }
    }
  }

  hasPendingBuy(mint: string): boolean {
    for (const p of this.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) return true;
    }
    return false;
  }

  hasPendingSell(mint: string): boolean {
    for (const p of this.pending.values()) {
      if (p.order.side === 'sell' && p.order.mint === mint) return true;
    }
    return false;
  }

  committedPositionCount(): number {
    const mints = new Set<string>(this.positions.keys());
    for (const p of this.pending.values()) {
      if (p.order.side === 'buy') mints.add(p.order.mint);
    }
    return mints.size;
  }

  freeCashLamports(): bigint {
    let free = this.cashLamports;
    for (const p of this.pending.values()) {
      free -= this.txFeeLamports;
      if (p.order.side === 'buy') {
        free -= BigInt(p.order.quote_lamports);
      }
    }
    return free;
  }

  materialize(drafts: readonly OrderDraft[], slot: number): WireOrder[] {
    const maxOrders = this.hello.caps.max_orders_per_batch;
    const count = Math.min(drafts.length, maxOrders);
    const out: WireOrder[] = [];
    for (let i = 0; i < count; i++) {
      const d = drafts[i];
      if (d.amount <= 0n) continue;
      const bps = Math.max(0, Math.min(10_000, Math.trunc(d.max_slippage_bps)));
      const id = `${d.side === 'buy' ? 'b' : 's'}${this.nextId++}`;
      const order: WireOrder =
        d.side === 'buy'
          ? {
              side: 'buy',
              client_id: id,
              mint: d.mint,
              quote_lamports: d.amount.toString(),
              max_slippage_bps: bps,
            }
          : {
              side: 'sell',
              client_id: id,
              mint: d.mint,
              token_amount: d.amount.toString(),
              max_slippage_bps: bps,
            };
      this.pending.set(id, { order, decidedSlot: slot });
      out.push(order);
    }
    return out;
  }
}

async function* iterLines(stream: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  const dec = new TextDecoder('utf-8', { fatal: true });
  const enc = new TextEncoder();
  let chunks: Uint8Array[] = [];
  let total = 0;

  const flush = (tail: Uint8Array): string => {
    let buf: Uint8Array = tail;
    if (chunks.length > 0) {
      buf = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        buf.set(c, off);
        off += c.byteLength;
      }
      buf.set(tail, off);
    }
    chunks = [];
    total = 0;
    if (buf.byteLength > 0 && buf[buf.byteLength - 1] === 0x0d) {
      buf = buf.subarray(0, buf.byteLength - 1);
    }
    return dec.decode(buf);
  };

  for await (const raw of stream) {
    const bytes = typeof raw === 'string' ? enc.encode(raw) : raw;
    let pos = 0;
    while (pos < bytes.byteLength) {
      const nl = bytes.indexOf(0x0a, pos);
      if (nl === -1) break;
      const seg = bytes.subarray(pos, nl);
      total += seg.byteLength;
      if (total > MAX_IN_LINE_BYTES) {
        throw new Error(`Input line exceeds ${MAX_IN_LINE_BYTES} bytes`);
      }
      yield flush(seg);
      pos = nl + 1;
    }
    if (pos < bytes.byteLength) {
      const rem = new Uint8Array(bytes.subarray(pos));
      total += rem.byteLength;
      if (total > MAX_IN_LINE_BYTES) {
        throw new Error(`Input line exceeds ${MAX_IN_LINE_BYTES} bytes`);
      }
      chunks.push(rem);
    }
  }
  if (total > 0) {
    yield flush(new Uint8Array(0));
  }
}

function writeOut(line: string): Promise<void> | void {
  const ok = process.stdout.write(line);
  if (!ok) {
    return new Promise<void>((resolve) => {
      process.stdout.once('drain', resolve);
    });
  }
}

export async function runReplayLoop(callbacks: RunnerCallbacks): Promise<void> {
  const enc = new TextEncoder();
  let ctx: EngineContext | null = null;

  for await (const line of iterLines(process.stdin)) {
    if (line.length === 0) continue;
    const msg = JSON.parse(line) as HelloMsg | BatchMsg | DoneMsg;
    if (msg.type === 'hello') {
      if (msg.protocol !== PROTOCOL_ID) {
        throw new Error(`Unsupported protocol: ${msg.protocol}`);
      }
      ctx = new EngineContext(msg);
      callbacks.onHello(msg);
    } else if (msg.type === 'batch') {
      if (ctx === null) {
        throw new Error('Received batch before hello');
      }
      ctx.ingestBatch(msg);
      const drafts = callbacks.onBatch(msg, ctx);
      const orders = ctx.materialize(drafts, msg.slot);
      let replyStr = JSON.stringify({ type: 'reply', seq: msg.seq, orders });
      if (enc.encode(replyStr).byteLength > MAX_OUT_LINE_BYTES) {
        // Trim orders deterministically if a reply ever approaches the wire limit
        while (orders.length > 0 && enc.encode(replyStr).byteLength > MAX_OUT_LINE_BYTES) {
          const dropped = orders.pop()!;
          ctx.pending.delete(dropped.client_id);
          replyStr = JSON.stringify({ type: 'reply', seq: msg.seq, orders });
        }
      }
      await writeOut(`${replyStr}\n`);
    } else if (msg.type === 'done') {
      callbacks.onDone?.(msg);
      return;
    }
  }
}
