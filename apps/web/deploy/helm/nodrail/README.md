# Nodrail Helm chart

This chart installs the console and API Deployment, Service, migration hook and scheduled delivery job. Provision PostgreSQL 17, an application database and its owner before installation. The migration owner needs `CREATEROLE` and the ability to manage Nodrail's roles. The migration job provisions separate restricted application and authentication logins.

Create these Secrets in the release namespace before running Helm. Use a dedicated Postgres cluster or restrict each login to its own database. Postgres roles are shared across databases on a cluster.

| Default Secret      | Required keys                                     | Optional keys                                   |
| ------------------- | ------------------------------------------------- | ----------------------------------------------- |
| `nodrail-app`       | `DATABASE_URL`, `AUTH_DATABASE_URL`                 | `DATABASE_CA`, `SMTP_URL`, `NOTIFICATIONS_FROM`, `WEBHOOK_SECRETS_KEY`, `SIGNING_SECRETS_KEY` |
| `nodrail-migrate`   | `MIGRATION_DATABASE_URL`, `APP_DATABASE_PASSWORD`, `AUTH_DATABASE_PASSWORD` | `APP_DATABASE_USER`, `DATABASE_CA`              |
| `nodrail-scheduler` | `NOTIFICATIONS_SECRET`                            |                                                 |

Set `DATABASE_URL` to use `APP_DATABASE_USER` (default `nodrail_app_login`) and `AUTH_DATABASE_URL` to use `nodrail_auth_login`. The passwords must match their respective entries in the migration Secret. Keep the owner connection in the migration Secret. Remote Postgres requires verified TLS. Provide a trusted PEM chain in `DATABASE_CA` in both database Secrets, or use `sslmode=verify-full` in each connection URL to use system roots.

Use HTTPS for a public `appOrigin`, including when TLS terminates upstream. Configure your trusted ingress or reverse proxy to overwrite a header with one client IP. Set `AUTH_CLIENT_IP_HEADER` through `extraEnv` to that header's name and restrict direct access to the app.

Build both images from the same source revision, push them to a registry your cluster can reach, and set `NODRAIL_IMAGE_REPOSITORY` and `NODRAIL_IMAGE_TAG` to the registry prefix and common tag you pushed.

```sh
helm upgrade --install control . --namespace nodrail \
  --set appOrigin=https://control.example.org \
  --set-string image.repository="$NODRAIL_IMAGE_REPOSITORY/server" \
  --set-string migration.repository="$NODRAIL_IMAGE_REPOSITORY/server-migrate" \
  --set-string image.tag="$NODRAIL_IMAGE_TAG" \
  --set-string 'extraEnv[0].name=AUTH_CLIENT_IP_HEADER' \
  --set-string 'extraEnv[0].value=X-Real-IP' \
  --wait --timeout 10m
```

Have the proxy overwrite `X-Real-IP`, or set the chart value to the header your proxy overwrites. The workloads run as UID and GID 1000 and use the Linux Restricted Pod Security settings.

| Values                                                                                       | Purpose                                                                                                        |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `appOrigin`                                                                                  | Public origin for links and authentication. Defaults to `http://localhost:3000` with Ingress disabled.         |
| `replicaCount`, `resources`                                                                  | App replicas and Kubernetes container resource settings. Start with one replica.                               |
| `nodeSelector`                                                                               | Optional Pod node selector. On mixed clusters, pin `kubernetes.io/arch` so replicas use the same server build. |
| `image.repository`, `image.digest`, `image.tag`, `image.pullPolicy`                          | App and scheduler image. Set the verified digest or use the tag, which defaults to the chart's app version.    |
| `migration.repository`, `migration.digest`, `migration.tag`                                  | Migration image. Set its own verified digest or use the tag, which defaults to the server image tag.           |
| `migration.existingSecret`, `migration.activeDeadlineSeconds`                                | Name of the migration Secret and hook deadline.                                                                |
| `appSecret`, `schedulerSecret`                                                               | Names of the existing app and scheduler Secrets.                                                               |
| `extraEnv`                                                                                   | Additional app settings in Kubernetes `EnvVar` format.                                                         |
| `service.port`                                                                               | Internal Service port. Defaults to 80.                                                                         |
| `ingress.enabled`, `ingress.host`, `ingress.className`, `ingress.annotations`, `ingress.tls` | Ingress requires an HTTPS `appOrigin` with the same public hostname.         |
| `scheduler.enabled`, `scheduler.schedule`                                                    | Delivery, retries and retention schedule. If disabled, supply an external scheduler.                           |

Migrations run before installation and upgrade. Back up the database first. After a failed hook, inspect the migration Job logs before retrying. Use the [first-account Job and protected-call walkthrough](https://nodrail.com/docs/self-hosting#install-on-kubernetes) with the same images and migration Secret. SMTP is optional and enables sign-in links, verified signup and password reset. Set `NOTIFICATIONS_FROM` and use `smtps://` for implicit TLS or `smtp://` for STARTTLS.

## Agent telemetry, runs and the scheduler

No new value or Secret key is needed for agent usage telemetry, run stops, active runs or PR outcomes. What the deployment must allow:

- **OTLP exports.** Agents' hosts send usage telemetry to `POST /api/v1/otlp/v1/metrics` and `POST /api/v1/otlp/v1/logs` with an `ndr_` machine credential or an `ndp_` personal token, and local run reports to `POST /api/v1/otlp/v1/traces` with an `ndp_` personal token, each as `application/x-protobuf` or `application/json` of at most 512 KiB. Let the Ingress or proxy pass request bodies of that size on those paths (with ingress-nginx, the default 1 MiB is enough).
- **The scheduler.** Keep `scheduler.enabled`, or call the same endpoint from your own scheduler. Each run delivers notifications, applies retention (measured usage, session-to-run links and PR outcomes go after a year, like runs) and sweeps coordination: it ends sessions whose 10-minute lease ran out, gives back their `max_active_runs` slots and records idle sessions. Reads don't wait for it: a lease that ran out stops counting at once, and idle is worked out from the clock whenever it is read, so the schedule only limits when these are written down.
- **Migrations.** Upgrading adds the tables for measured usage (`usage_points`, `run_sessions`), active sessions, path touches and locks (`active_sessions`, `run_touches`, `path_locks`) and PR outcomes (`pr_outcomes`), and columns for run stops and telemetry budgets. They run in the migration hook like any other; back up first.
- **CI outcomes.** `nodrail outcome submit` posts to `POST /api/v1/outcomes` with a GitHub Actions OIDC token, as evidence does, so the server must be reachable from your CI runners.

Run chart regressions from `apps/web` with `node --test tests/helm.test.mjs` and Helm installed.
