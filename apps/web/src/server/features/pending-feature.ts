/**
 * A feature this server lists only once it does it: `served` turns true in
 * the change that implements it, never before, since a hook or a publish
 * that finds the name sends what it stands for. One that also needs the
 * deployment's configuration reads it each time.
 */
export type PendingFeature = { name: string; readonly served: boolean };
