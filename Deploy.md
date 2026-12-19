# AI Gateway VPS deployment runbook

This describes the intended VPS deployment. The VPS address, DNS names, MongoDB provider, and live deployment status have not been confirmed.

## Deployment shape

GitHub Actions builds one image for the monolith, publishes it to GHCR, then deploys it to staging. A manual workflow run can deploy that same image to production after staging passes its container health check.

Each environment runs one Compose service:

| Environment | Compose project | Host port |
| --- | --- | --- |
| Staging | gateway-staging | 5001 |
| Production | gateway-production | 5000 |

Caddy runs on the VPS host and forwards HTTPS traffic to those loopback ports. MongoDB is external to Compose. The current application starts its platform worker in the gateway process. The active cache and message broker paths are in memory, so this deployment does not add Redis, RabbitMQ, or separate worker containers.

Run only one gateway container per environment. Quota state is process local, and the source has no shutdown flush hook. Deployments recreate the container and can briefly interrupt requests. Quota updates not yet flushed to MongoDB may be lost.

## VPS network and software

Use an Ubuntu VPS with SSH key authentication. Confirm its architecture with:

    uname -m

The included image workflow targets linux/amd64, which requires an x86_64 VPS. For an aarch64 VPS, change the workflow platform and configure an ARM64 build.

Allow inbound TCP 22, 80, and 443 in both the VPS firewall and the cloud provider firewall or network security group. Restrict SSH to trusted source addresses where possible. Do not expose ports 5000 or 5001 publicly.

Install Docker Engine and the Compose plugin from Docker’s official Ubuntu package repository:

    sudo apt update
    sudo apt install -y ca-certificates curl gnupg
    sudo install -m 0755 -d /etc/apt/keyrings
    sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    sudo chmod a+r /etc/apt/keyrings/docker.asc

    echo \
      "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | \
      sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

    sudo apt update
    sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    sudo systemctl enable --now docker

Add the deployment user to the docker group, then reconnect its SSH session:

    sudo usermod -aG docker "$USER"

The docker group grants root equivalent access on the VPS. Use a dedicated deployment account.

Create the deployment directory:

    mkdir -p "$HOME/opt/inference"
    chmod 700 "$HOME/opt/inference"

The workflow stores environment files and the Compose definition in this directory. It uploads the Compose definition from the deployed commit; the VPS does not need a Git checkout.

If using UFW, allow SSH before enabling the firewall:

    sudo ufw allow OpenSSH
    sudo ufw allow 80/tcp
    sudo ufw allow 443/tcp
    sudo ufw status verbose
    sudo ufw enable

Do not add firewall rules for ports 5000 or 5001.

## DNS and Caddy

Create A records for `inference.rapid-minds.com` and `staging-inference.rapid-minds.com` that both point to `104.214.176.229`. If using Cloudflare with Caddy managing certificates, set both records to DNS only and remove any staging record that points to Vercel.

Install Caddy on the VPS host using its official Ubuntu package source:

    sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
    sudo install -m 0755 -d /usr/share/keyrings
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt | sudo tee /etc/apt/sources.list.d/caddy-stable.list
    sudo apt update
    sudo apt install -y caddy
    sudo systemctl enable --now caddy

Edit /etc/caddy/Caddyfile with the site mappings below:

    inference.rapid-minds.com {
        reverse_proxy 127.0.0.1:5000
    }

    staging-inference.rapid-minds.com {
        reverse_proxy 127.0.0.1:5001
    }

Validate and reload Caddy:

    sudo caddy fmt --overwrite /etc/caddy/Caddyfile
    sudo caddy validate --config /etc/caddy/Caddyfile
    sudo systemctl reload caddy
    sudo systemctl status caddy --no-pager

Caddy must be able to reach the loopback ports. Do not add public firewall rules for those ports.

## Runtime environment files

Create $HOME/opt/inference/.env.staging and .env.production. Set permissions to 600. Keep them out of GitHub and the image. Use LF line endings.

Create or edit the files on the VPS:

    cd "$HOME/opt/inference"
    touch .env.staging .env.production
    chmod 600 .env.staging .env.production
    nano .env.staging

The staging file should start with:

    GATEWAY_IMAGE=
    APP_ENV_FILE=.env.staging
    GATEWAY_HOST_PORT=5001

    MONGO_URL='mongodb+srv://<user>:<encoded-password>@<host>/<staging-database>?<provider-options>'
    SUPER_ADMIN_USERNAME=<staging-admin-name>
    SUPER_ADMIN_PASSWORD=<staging-admin-password>
    ADMIN_JWT_SECRET=<at-least-32-characters>
    FOUNDRY_BASE_URL=https://<resource>.openai.azure.com/openai/v1
    FOUNDRY_API_KEY=<staging-foundry-key>

    FOUNDRY_MAX_REQUEST_TOKENS=150000
    FOUNDRY_DEFAULT_OUTPUT_RESERVATION_TOKENS=16384

For production, set APP_ENV_FILE=.env.production, GATEWAY_HOST_PORT=5000, and production credentials. Use a separate MongoDB database or account for each environment. Do not point staging at production data.

Configure the MongoDB provider to allow connections from the VPS address and use the provider’s required TLS settings. Confirm that the VPS can make outbound HTTPS connections to the Foundry endpoint.

GATEWAY_IMAGE may be blank for the first deployment. The workflow inserts the pinned image digest before validating Compose. After deployment, the file contains the current digest.

The application requires MONGO_URL, SUPER_ADMIN_USERNAME, SUPER_ADMIN_PASSWORD, ADMIN_JWT_SECRET, FOUNDRY_BASE_URL, and FOUNDRY_API_KEY. The admin password must be at least 12 characters; the JWT secret must be at least 32 characters. Optional mail, storage, and token reservation settings are defined in src/global/environment.config.ts.

Quote values containing dollar signs with single quotes. Percent encode special characters in MongoDB URI credentials.

The initial administrator seed creates the account only when the configured username is absent. Changing SUPER_ADMIN_PASSWORD later does not rotate an existing account’s password.

Startup calls Mongoose syncIndexes() for registered models. Mongoose documents that this can drop indexes absent from the schemas. Review the schema index diff and back up production data before the first production deployment. The MongoDB account needs permission to reconcile indexes, and existing data must not conflict with unique indexes.

## GHCR access

The publishing workflow uses GITHUB_TOKEN to publish the image. The VPS needs a separate credential to pull a private package.

Create a GitHub token with read:packages access to the gateway package. Log in on the VPS interactively:

    docker login ghcr.io --username <github-owner>
    chmod 600 "$HOME/.docker/config.json"

Do not put this token in either application environment file or in the repository. Confirm that the GitHub account can read the package.

## GitHub Actions configuration

Create GitHub Environments named staging and production. For each environment, configure these variables:

* VPS_HOST: VPS IPv4 address or DNS name
* VPS_USER: deployment SSH user

Configure these secrets in each environment:

* VPS_SSH_KEY: private key for the deployment user
* VPS_KNOWN_HOSTS: verified SSH host key entry for the VPS

Verify the VPS host key fingerprint through a trusted channel before storing its known hosts entry. Set production environment protection rules if production approval is required. Restrict deployment branches to main.

The workflow builds pull requests without publishing or deploying. A push to main publishes a digest and deploys it to staging. A manual run from main can deploy that same digest to production after staging succeeds.

The image digest, rather than a mutable tag, is the release identifier. Deployment output records the old and new image references.

## Deploy and check an environment

A successful workflow deployment validates the Compose configuration, pulls the selected image, starts the container, and waits for its Docker health check.

Check staging from the VPS:

    cd "$HOME/opt/inference"
    docker compose -p gateway-staging --env-file .env.staging config --quiet
    docker compose -p gateway-staging --env-file .env.staging ps
    docker compose -p gateway-staging --env-file .env.staging logs --tail=100 gateway

Use gateway-production and .env.production for production.

Check the public route through Caddy:

    curl -i https://staging-inference.rapid-minds.com/health
    curl -i https://inference.rapid-minds.com/health

The application health endpoint reports process uptime and broker queue statistics. It does not continuously check MongoDB. Startup does not begin listening until MongoDB initialization, index synchronization, admin seeding, and worker startup have completed.

The workflow checks container health on the VPS. It does not verify Caddy or public DNS. Check the public route after deployment.

Both DNS names should resolve directly to the VPS address. Allow inbound TCP 80 and 443 in UFW and the cloud firewall or network security group. A timeout indicates that Caddy is not publicly reachable. A Vercel `DEPLOYMENT_NOT_FOUND` response means the staging DNS record still routes to Vercel instead of this VPS.

Application console output is available through docker compose logs. The logger also writes detailed errors to /app/logs/error.log inside the container. No volume preserves that file across container replacement.

Monitor host capacity with:

    docker stats --no-stream
    docker system df
    free -h
    df -h

## Roll back

The deploy workflow restores the previous environment file and Compose service automatically if the new container does not become healthy.

### Recover a failed first deployment

If the first deployment creates a container but fails its health check, there is no previous image digest to restore. The workflow restores the environment file, stops the failed container, and retains it for log inspection. A later deploy refuses to continue while that unrecorded container exists.

Inspect the staging container and its logs on the VPS:

    docker ps -a --filter label=com.docker.compose.project=gateway-staging --filter label=com.docker.compose.service=gateway
    docker logs --tail=200 <container-id>

After confirming the container is the stopped one from the failed first deployment, remove that exact container:

    docker rm <container-id>

Do not remove a running gateway container. Then rerun the failed staging job to reuse its published image digest, or start a new workflow run from main.

For a manual rollback, find the previous pinned digest in the deployment job output, then set GATEWAY_IMAGE in the selected environment file to that digest. Pull and recreate the gateway:

    cd "$HOME/opt/inference"
    docker compose -p gateway-production --env-file .env.production pull gateway
    docker compose -p gateway-production --env-file .env.production up -d --no-build gateway
    docker compose -p gateway-production --env-file .env.production ps
    docker compose -p gateway-production --env-file .env.production logs --tail=100 gateway

Use the staging project and file names for staging rollback. Confirm /health through Caddy after the rollback.

Do not remove old GHCR versions or prune locally cached images until the rollback image is no longer needed. MongoDB backup and restore remain the responsibility of the database provider and are not configured by these deployment files.
