# CLI access

A local stage needs no credentials and the CLI acts as the owner. The deployed flow below is for a future stage. The stack currently runs locally only ([#14](https://github.com/maxime-filippini/pokus/issues/14)).

## Connect the CLI to a deployed stage

1. The stage administrator creates a [Cloudflare Access service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/#create-a-service-token) and selects that token in a [Service Auth policy](https://developers.cloudflare.com/cloudflare-one/access-controls/authenticate-agents/#use-service-tokens) on the stage's Access application. Pokus expects one service token per stage. The Worker setting `POKUS_AUTOMATION_CLIENT_ID` must match the token's Client ID.
2. An authorized operator stores the Client ID and Client Secret in a file outside the repository with mode `600`. The file contains `{"clientId": "…", "clientSecret": "…"}`. Cloudflare shows the secret when it creates the token. Keep the secret out of shell history, chat, and Git.
3. From the repository root, set the stage's HTTPS origin and the path to the credentials file. Start with a read-only request.

```sh
POKUS_URL=https://preview.example.com \
POKUS_ACCESS_CREDENTIALS_FILE="$HOME/.config/pokus/preview.json" \
pnpm exec pokus workspaces list
```

You can export `POKUS_URL` and `POKUS_ACCESS_CREDENTIALS_FILE` for repeated commands in the same shell. If a secret manager supplies credentials through the environment, set both `POKUS_ACCESS_CLIENT_ID` and `POKUS_ACCESS_CLIENT_SECRET` and leave `POKUS_ACCESS_CREDENTIALS_FILE` unset.

Every CLI invocation using the stage's service token runs as the same `automation` identity, regardless of who runs it. The list includes only workspaces automation created, so a successful empty list is normal on a fresh stage. Production denies automation delete, restore, and purge. See the [access matrix](access-matrix.md).

## Human sign-in and CLI access

People admitted by an Access Allow policy sign in with their own account, and Access issues each person an individual [session](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/). Pokus also checks that identity. Today it recognizes the configured owner email and the stage's automation identity, so expanding the Access policy alone leaves other human accounts without Pokus access.

To let people use the CLI as themselves, Pokus would need a user sign-in flow for the CLI and per-user workspace authorization in the app.
