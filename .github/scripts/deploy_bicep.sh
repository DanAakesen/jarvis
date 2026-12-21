#!/usr/bin/env bash
# Deploy infra/main.bicep as the fixed deployment "jarvis-infra" (P0-11) and
# write its outputs to $1. Optional $2 is the backend image; without it the
# running backend image is kept, and before any backend exists the template
# skips the backend app. Requires an Azure CLI login, SUBSCRIPTION_ID,
# RESOURCE_GROUP and INFRA_DEPLOYMENT. IDs come from the committed bootstrap
# output; the Foundry timestamp from infra/main.parameters.json.
set -euo pipefail
umask 077

outputs="$1"
image="${2:-}"
identity=$(jq -er '.backendIdentity.resourceId' infra/bootstrap.output.json)
sql_group=$(jq -er '.sqlAdminGroup.objectId' infra/bootstrap.output.json)
if [[ -z "${JARVIS_BUDGET_CONTACT_EMAILS:-}" ]]; then
  echo "::error::Set JARVIS_BUDGET_CONTACT_EMAILS to the comma-separated alert recipients, including Dan."
  exit 1
fi
budget_emails=$(jq -cn --arg value "$JARVIS_BUDGET_CONTACT_EMAILS" \
  '$value | split(",") | map(gsub("^\\s+|\\s+$"; ""))')
if ! jq -e 'length > 0 and all(.[]; test("^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$"))' <<<"$budget_emails" >/dev/null; then
  echo "::error::JARVIS_BUDGET_CONTACT_EMAILS must contain valid comma-separated email addresses."
  exit 1
fi
budget_parameters=$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/jarvis-budget-parameters.XXXXXX")
chmod 600 "$budget_parameters"
trap 'rm -f "$budget_parameters"; if [[ -n "${RUNNER_TEMP:-}" ]]; then
  rm -f "$RUNNER_TEMP/backend-log-probe.params.json"; fi
  for private_file in "${pi_backends:-}" "${pi_secrets:-}" "${pi_parameters:-}"; do
    [[ -z "$private_file" ]] || rm -f "$private_file"
  done' EXIT
jq -n --argjson emails "$budget_emails" \
  '{parameters: {budgetContactEmails: {value: $emails}}}' >"$budget_parameters"

backend_apps=$(az containerapp list --resource-group "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" \
  --query "[?starts_with(name, 'ca-jarvis-backend-')].{name:name,image:properties.template.containers[0].image,nativePush:properties.template.containers[0].env[?name=='JARVIS_APPROVAL_NOTIFICATIONS_ENABLED'],sandboxes:properties.template.containers[0].env[?starts_with(name, 'JARVIS_FACTORY_SANDBOX_')],copilot:properties.template.containers[0].env[?name=='FOUNDRY_COPILOT_AGENT_NAME' || name=='FOUNDRY_COPILOT_AGENT_VERSION' || name=='FOUNDRY_COPILOT_DEFINITION_SHA256' || name=='FOUNDRY_COPILOT_POLICY_COMPATIBILITY'],pi:properties.template.containers[0].env[?starts_with(name, 'JARVIS_PI_')],voice:properties.template.containers[0].env[?name=='JARVIS_VOICE_AGENT_NAME' || name=='JARVIS_VOICE_STARTUP_GREETING'],live:properties.template.containers[0].env[?name=='JARVIS_LIVE_TRIAL_DEPLOYMENT' || name=='JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT']}" \
  --output json --only-show-errors)
if ! jq -e 'type == "array" and length <= 1 and all(.[]; type == "object")' <<<"$backend_apps" >/dev/null; then
  echo "::error::Unable to identify one existing backend configuration."
  exit 1
fi
if [[ -z "$image" ]]; then
  image=$(jq -r '.[0].image // ""' <<<"$backend_apps")
fi
copilot_env=$(jq -c '.[0].copilot // []' <<<"$backend_apps")
if ! copilot_values=$(jq -cer '
  if type != "array" or any(.[]; type != "object" or
      (.name != "FOUNDRY_COPILOT_AGENT_NAME" and
       .name != "FOUNDRY_COPILOT_AGENT_VERSION" and
       .name != "FOUNDRY_COPILOT_DEFINITION_SHA256" and
       .name != "FOUNDRY_COPILOT_POLICY_COMPATIBILITY") or
      (.value | type != "string")) or
      (map(.name) | unique | length) != length then error
  else reduce .[] as $item ({}; .[$item.name] = $item.value)
  end
' <<<"$copilot_env"); then
  echo "::error::Existing Copilot target configuration is invalid."
  exit 1
fi
copilot_agent_name=$(jq -r '.FOUNDRY_COPILOT_AGENT_NAME // ""' <<<"$copilot_values")
copilot_agent_version=$(jq -r '.FOUNDRY_COPILOT_AGENT_VERSION // ""' <<<"$copilot_values")
copilot_definition_sha256=$(jq -r '.FOUNDRY_COPILOT_DEFINITION_SHA256 // ""' <<<"$copilot_values")
copilot_policy_receipt=$(jq -r '.FOUNDRY_COPILOT_POLICY_COMPATIBILITY // ""' <<<"$copilot_values")
# An absent/malformed policy receipt stays unavailable without blocking Current.
if [[ ! "$copilot_policy_receipt" =~ ^[0-9a-f]{64}$ ]]; then copilot_policy_receipt=""; fi
copilot_value_count=$(jq 'length' <<<"$copilot_env")
if (( copilot_value_count != 0 )); then
  if [[ ! "$copilot_agent_name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ||
        "$copilot_agent_name" == jarvis ||
        ! "$copilot_agent_version" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ||
        ! "$copilot_definition_sha256" =~ ^[0-9a-f]{64}$ ]]; then
    echo "::error::Existing Copilot target configuration is invalid."
    exit 1
  fi
fi

parameters=(backendIdentityResourceId="$identity" sqlAdminGroupObjectId="$sql_group")
sandbox_configuration=$(jq -cer '
  .[0].sandboxes // [] | if type != "array" or any(.[];
    (.name | IN("JARVIS_FACTORY_SANDBOX_IMAGE_ID", "JARVIS_FACTORY_SANDBOX_SUBSCRIPTION",
      "JARVIS_FACTORY_SANDBOX_IDENTITY_CLIENT_ID", "JARVIS_FACTORY_SANDBOX_BACKEND_URL",
      "JARVIS_FACTORY_SANDBOX_ENABLED") | not) or (.value | type != "string"))
    then error else reduce .[] as $item ({}; .[$item.name] = $item.value) end
' <<<"$backend_apps")
parameters+=(factorySandboxConfiguration="$sandbox_configuration")
native_push_enabled=$(jq -er '.[0].nativePush // [] | if length == 0 then "false"
  elif length == 1 and (.[0].value == "true" or .[0].value == "false") then .[0].value
  else error("Invalid native push configuration") end' <<<"$backend_apps")
parameters+=(nativePushEnabled="$native_push_enabled")

pi_backends="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/jarvis-pi-backends.json"
pi_secrets="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/jarvis-pi-secrets.json"
pi_parameters="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/jarvis-pi-backend-parameters.json"
printf '%s' "$backend_apps" >"$pi_backends"
chmod 600 "$pi_backends"
backend_name=$(jq -r '.[0].name // ""' <<<"$backend_apps")
if [[ -n "$backend_name" ]]; then
  az containerapp secret list --name "$backend_name" --resource-group "$RESOURCE_GROUP" \
    --subscription "$SUBSCRIPTION_ID" --show-values --output json --only-show-errors >"$pi_secrets"
else
  printf '[]' >"$pi_secrets"
fi
chmod 600 "$pi_secrets"
python .github/scripts/pi_backend_configuration.py \
  --backends "$pi_backends" --secrets "$pi_secrets" \
  --agent-name "$(jq -er .agentName agents/pi/definition.json)" \
  --output "$pi_parameters"
parameters+=("@$pi_parameters")
# The opt-in GPT-Live trial pair is set by the owner on the running app, not by Bicep, so a template deploy must carry it forward or it is dropped.
live_trial_configuration=$(python .github/scripts/live_trial_configuration.py --backends "$pi_backends")
parameters+=(liveTrialConfiguration="$live_trial_configuration")
if ! existing_azure_client=$(jq -r '.[0].pi // [] | map(select(.name == "JARVIS_PI_AZURE_MCP_CLIENT_ID")) | .[0].value // ""' <<<"$backend_apps"); then
  echo "::error::Existing PI Azure MCP configuration is invalid."
  exit 1
fi
if [[ -z "${JARVIS_AZURE_MCP_CLIENT_ID:-}" && -n "$existing_azure_client" ]]; then
  JARVIS_AZURE_MCP_CLIENT_ID="$existing_azure_client"
fi


if [[ -f "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/backend-log-preflight.private.json" ]]; then
  python .github/scripts/backend_log_probe_parameters.py
  parameters+=("@${RUNNER_TEMP}/backend-log-probe.params.json")
fi
vault_mirror_requested="${JARVIS_VAULT_MIRROR_ENABLED:-false}"
vault_mirror_required_failure() {
  echo "::error title=Vault mirror::$1"
  exit 1
}
if [[ -n "${GITHUB_APP_ID:-}" ]]; then
  if [[ "$GITHUB_APP_ID" =~ ^[1-9][0-9]{0,19}$ ]]; then
    parameters+=(githubAppId="$GITHUB_APP_ID")
  elif [[ "$vault_mirror_requested" == true ]]; then
    vault_mirror_required_failure "The GitHub App ID is invalid; fix the repository variable before deploying."
  else
    echo "::error::GITHUB_APP_ID must be a positive decimal identifier"
    exit 1
  fi
elif [[ "$vault_mirror_requested" == true ]]; then
  vault_mirror_required_failure "The GitHub App ID is missing; set it before deploying."
fi
if [[ -n "${JARVIS_PC_BRIDGE_CLIENT_ID:-}" ]]; then
  [[ "$JARVIS_PC_BRIDGE_CLIENT_ID" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || {
    echo "::error::JARVIS_PC_BRIDGE_CLIENT_ID must be a UUID"
    exit 1
  }
  parameters+=(pcBridgeClientId="$JARVIS_PC_BRIDGE_CLIENT_ID")
fi
if [[ -n "${JARVIS_AZURE_MCP_CLIENT_ID:-}" ]]; then
  [[ "$JARVIS_AZURE_MCP_CLIENT_ID" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || {
    echo "::error::JARVIS_AZURE_MCP_CLIENT_ID must be a UUID"
    exit 1
  }
  parameters+=(azureMcpClientId="$JARVIS_AZURE_MCP_CLIENT_ID")
fi
if [[ -n "${JARVIS_GOOGLE_TIME_ZONE:-}" ]]; then
  [[ "$JARVIS_GOOGLE_TIME_ZONE" =~ ^(UTC|[A-Za-z_+-]+(/[A-Za-z0-9_+-]+)+)$ ]] || {
    echo "::error::JARVIS_GOOGLE_TIME_ZONE must be an IANA time zone."
    exit 1
  }
  parameters+=(jarvisGoogleTimeZone="$JARVIS_GOOGLE_TIME_ZONE")
fi
apple_maps_server_enabled="${JARVIS_APPLE_MAPS_SERVER_ENABLED:-false}"
if [[ "$apple_maps_server_enabled" != true && "$apple_maps_server_enabled" != false ]]; then
  echo "::error::JARVIS_APPLE_MAPS_SERVER_ENABLED must be exactly true or false."
  exit 1
fi
parameters+=(appleMapsServerEnabled="$apple_maps_server_enabled")
if [[ -n "${ENTRA_JARVIS_AGENT_OBJECT_ID:-}" ]]; then
  parameters+=(jarvisAgentObjectId="$ENTRA_JARVIS_AGENT_OBJECT_ID")
fi
if [[ -n "$image" ]]; then
  parameters+=(backendImage="$image")
else
  echo "::notice title=Deploy::No backend image exists yet; this Bicep pass skips the backend app."
fi
if [[ -n "$copilot_agent_name" ]]; then
  parameters+=(foundryCopilotAgentName="$copilot_agent_name"
    foundryCopilotAgentVersion="$copilot_agent_version"
    foundryCopilotDefinitionSha256="$copilot_definition_sha256"
    foundryCopilotPolicyCompatibility="$copilot_policy_receipt")
fi

vault_mirror_enabled="$vault_mirror_requested"
vault_mirror_image=""
if [[ "$vault_mirror_enabled" != true && "$vault_mirror_enabled" != false ]]; then
  vault_mirror_required_failure "JARVIS_VAULT_MIRROR_ENABLED must be exactly true or false."
fi

vault_mirror_write_back="${JARVIS_VAULT_MIRROR_WRITE_BACK:-dry-run}"
vault_mirror_max_changed="${JARVIS_VAULT_MIRROR_MAX_CHANGED:-25}"
vault_mirror_max_deletes="${JARVIS_VAULT_MIRROR_MAX_DELETES:-3}"
if [[ "$vault_mirror_enabled" == true ]] &&
  { [[ "$vault_mirror_write_back" != dry-run && "$vault_mirror_write_back" != on ]] ||
    [[ ! "$vault_mirror_max_changed" =~ ^[1-9][0-9]{0,2}$ ]] ||
    (( vault_mirror_max_changed > 100 )) ||
    [[ ! "$vault_mirror_max_deletes" =~ ^(0|[1-9][0-9]?)$ ]] ||
    (( vault_mirror_max_deletes > 10 )); }; then
  vault_mirror_required_failure "The write-back mode or change caps are invalid; fix the repository variables before deploying."
fi

if [[ "$vault_mirror_enabled" == true ]]; then
  if [[ ! -f apps/vault-mirror/Dockerfile ]]; then
    vault_mirror_required_failure "apps/vault-mirror/Dockerfile is absent."
  elif [[ ! "${GITHUB_SHA:-}" =~ ^[0-9a-fA-F]{40}$ ]]; then
    vault_mirror_required_failure "GITHUB_SHA is unavailable."
  elif [[ ! "${GITHUB_APP_ID:-}" =~ ^[1-9][0-9]{0,19}$ ]]; then
    vault_mirror_required_failure "JARVIS_GITHUB_APP_ID is unavailable."
  else
    registry_outputs=$(az deployment group show --name "$INFRA_DEPLOYMENT" --resource-group "$RESOURCE_GROUP" \
      --subscription "$SUBSCRIPTION_ID" \
      --query 'properties.outputs.{name:containerRegistryName.value,host:containerRegistryLoginServer.value}' \
      --output json --only-show-errors 2>/dev/null || true)
    registry=$(jq -r '.name // ""' <<<"$registry_outputs")
    registry_host=$(jq -r '.host // ""' <<<"$registry_outputs")
    if [[ -z "$registry" || -z "$registry_host" ]]; then
      vault_mirror_required_failure "The existing registry outputs are unavailable."
    elif az acr login --name "$registry" --subscription "$SUBSCRIPTION_ID" --only-show-errors &&
      docker build --platform linux/amd64 --tag "$registry_host/jarvis-vault-mirror:$GITHUB_SHA" \
        --file apps/vault-mirror/Dockerfile . &&
      docker push "$registry_host/jarvis-vault-mirror:$GITHUB_SHA"; then
      vault_mirror_digest=$(az acr manifest show-metadata --registry "$registry" \
        --name "jarvis-vault-mirror:$GITHUB_SHA" --subscription "$SUBSCRIPTION_ID" \
        --query digest --output tsv --only-show-errors 2>/dev/null || true)
      if [[ "$vault_mirror_digest" =~ ^sha256:[0-9a-fA-F]{64}$ ]]; then
        vault_mirror_image="$registry_host/jarvis-vault-mirror@$vault_mirror_digest"
      else
        vault_mirror_required_failure "The built image digest is unavailable."
      fi
    else
      vault_mirror_required_failure "The image build or push failed; no partial infrastructure deployment was attempted."
    fi
  fi
fi

remove_vault_mirror() {
  local job_name identities outputs registry_name vault_name storage_name registry_id vault_id storage_id group_id scopes_json
  job_name=$(az containerapp job list --resource-group "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" \
    --query "[?name=='job-jarvis-vault-mirror'].name | [0]" --output tsv --only-show-errors) || return 1
  if [[ -n "$job_name" && "$job_name" != None ]]; then
    az containerapp job delete --name "$job_name" --resource-group "$RESOURCE_GROUP" \
      --subscription "$SUBSCRIPTION_ID" --yes --output none --only-show-errors || return 1
  fi
  identities=$(az identity list --resource-group "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" \
    --query "[?starts_with(name, 'id-jarvis-vault-mirror-')].{name:name,principalId:principalId}" \
    --output json --only-show-errors) || return 1
  jq -e 'type == "array"' <<<"$identities" >/dev/null || return 1
  if [[ "$(jq 'length' <<<"$identities")" == 0 ]]; then
    return 0
  fi
  outputs=$(az deployment group show --name "$INFRA_DEPLOYMENT" --resource-group "$RESOURCE_GROUP" \
    --subscription "$SUBSCRIPTION_ID" --query properties.outputs --output json --only-show-errors) || return 1
  registry_name=$(jq -er '.containerRegistryName.value' <<<"$outputs") || return 1
  vault_name=$(jq -er '.keyVaultName.value' <<<"$outputs") || return 1
  storage_name=$(jq -er '.storageAccountName.value' <<<"$outputs") || return 1
  registry_id=$(az acr show --name "$registry_name" --resource-group "$RESOURCE_GROUP" \
    --subscription "$SUBSCRIPTION_ID" --query id --output tsv --only-show-errors) || return 1
  vault_id=$(az keyvault show --name "$vault_name" --subscription "$SUBSCRIPTION_ID" \
    --query id --output tsv --only-show-errors) || return 1
  storage_id=$(az storage account show --name "$storage_name" --resource-group "$RESOURCE_GROUP" \
    --subscription "$SUBSCRIPTION_ID" --query id --output tsv --only-show-errors) || return 1
  group_id=$(az group show --name "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION_ID" \
    --query id --output tsv --only-show-errors) || return 1
  scopes_json=$(jq -cn --arg registry "$registry_id" --arg vault "$vault_id" --arg storage "$storage_id" \
    --arg group "$group_id" \
    '[$group, $registry, $vault, ($storage + "/blobServices/default/containers/vault-mirror-state"), ($storage + "/blobServices/default/containers/vault-mirror-status")]') || return 1
  while IFS=$'\t' read -r identity_name principal_id; do
    [[ -n "$identity_name" ]] || continue
    while IFS= read -r scope; do
      assignment_ids=$(az role assignment list --scope "$scope" --assignee-object-id "$principal_id" \
        --fill-principal-name false --subscription "$SUBSCRIPTION_ID" \
        --query '[].id' --output tsv --only-show-errors) || return 1
      while IFS= read -r assignment_id; do
        [[ -n "$assignment_id" ]] || continue
        az role assignment delete --ids "$assignment_id" --subscription "$SUBSCRIPTION_ID" \
          --output none --only-show-errors || return 1
      done <<<"$assignment_ids"
    done < <(jq -r '.[]' <<<"$scopes_json")
    az identity delete --name "$identity_name" --resource-group "$RESOURCE_GROUP" \
      --subscription "$SUBSCRIPTION_ID" --output none --only-show-errors || return 1
  done < <(jq -r '.[] | [.name, .principalId] | @tsv' <<<"$identities")
}

if [[ "${JARVIS_VAULT_MIRROR_ENABLED:-}" == false ]]; then
  if remove_vault_mirror; then
    echo "::notice title=Vault mirror::Removed the scheduled job, dedicated identity and its role assignments; retained private state/status containers."
  elif [[ "${GITHUB_EVENT_NAME:-}" == push ]]; then
    echo "::warning title=Vault mirror::Teardown is incomplete; a later infrastructure run will retry it."
  else
    echo "::error::Vault mirror teardown failed; retry the Deploy workflow."
    exit 1
  fi
fi

parameters+=(vaultMirrorEnabled="$vault_mirror_enabled")
if [[ "$vault_mirror_enabled" == true ]]; then
  parameters+=(vaultMirrorImage="$vault_mirror_image"
    vaultMirrorWriteBack="$vault_mirror_write_back"
    vaultMirrorMaxChanged="$vault_mirror_max_changed"
    vaultMirrorMaxDeletes="$vault_mirror_max_deletes")
fi

az deployment group create --name "$INFRA_DEPLOYMENT" --resource-group "$RESOURCE_GROUP" \
  --subscription "$SUBSCRIPTION_ID" --mode Incremental --template-file infra/main.bicep \
  --parameters @infra/main.parameters.json --parameters "@$budget_parameters" --parameters "${parameters[@]}" \
  --output none --only-show-errors
az deployment group show --name "$INFRA_DEPLOYMENT" --resource-group "$RESOURCE_GROUP" \
  --subscription "$SUBSCRIPTION_ID" --query properties.outputs --output json --only-show-errors >"$outputs"
