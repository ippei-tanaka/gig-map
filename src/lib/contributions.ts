import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * A contribution is one visitor's "released" silhouette.
 * `points` is a flat array of quantized [x, y, brightness] triples, each 0–255.
 * x/y are positions inside the 4:3 camera frame, so a cluster keeps the
 * shape of the person who left it.
 */
export type Contribution = {
  id: string;
  hue: number; // 0..1
  points: number[];
  message?: string | null; // the visitor's own words, optional
  created_at?: string;
};

const TABLE = "contributions";
const LOCAL_KEY = "gig-map:contributions";
const LOAD_LIMIT = 700;

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

export const supabase: SupabaseClient | null =
  url && key ? createClient(url, key) : null;

export const isOnline = supabase !== null;

function readLocal(): Contribution[] {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "[]");
  } catch {
    return [];
  }
}

export async function loadContributions(): Promise<Contribution[]> {
  if (!supabase) return readLocal();
  const { data, error } = await supabase
    .from(TABLE)
    .select("id, hue, points, message, created_at")
    .order("created_at", { ascending: false })
    .limit(LOAD_LIMIT);
  if (error) {
    console.error(`Failed to load contributions: ${error.message}`, error);
    return [];
  }
  return (data ?? []).reverse();
}

export async function saveContribution(c: Contribution): Promise<void> {
  if (!supabase) {
    const all = readLocal();
    all.push(c);
    localStorage.setItem(LOCAL_KEY, JSON.stringify(all.slice(-LOAD_LIMIT)));
    return;
  }
  const { error } = await supabase
    .from(TABLE)
    .insert({ id: c.id, hue: c.hue, points: c.points, message: c.message ?? null });
  if (error) console.error(`Failed to save contribution: ${error.message}`, error);
}

/**
 * Live updates: new contributions from anyone, and how many people are here
 * right now. Returns an unsubscribe function.
 */
export function subscribe(handlers: {
  onInsert: (c: Contribution) => void;
  onPresence: (count: number) => void;
}): () => void {
  if (!supabase) {
    handlers.onPresence(1);
    return () => {};
  }
  const client = supabase;
  const channel = client.channel("galaxy", {
    config: { presence: { key: crypto.randomUUID() } },
  });

  channel
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: TABLE },
      (payload) => handlers.onInsert(payload.new as Contribution),
    )
    .on("presence", { event: "sync" }, () => {
      handlers.onPresence(Object.keys(channel.presenceState()).length);
    })
    .subscribe((status) => {
      if (status === "SUBSCRIBED") channel.track({ at: Date.now() });
    });

  return () => {
    client.removeChannel(channel);
  };
}
