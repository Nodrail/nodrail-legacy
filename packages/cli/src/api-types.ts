// Shapes of the personal API that don't need its client.

export type Scope =
  | "read"
  | "rules:write"
  | "agents:manage"
  | "members:manage"
  | "workspace:settings"
  | "inventory:write";

/** A workspace's signing key: its public half, and whether it signs yet. */
export type SigningKey = {
  id: string;
  fingerprint: string;
  public_key: string;
  state: "signing" | "next";
};

/** `configured` is false on a control plane that signs nothing. */
export type SigningKeys = { configured: boolean; keys: SigningKey[] };
