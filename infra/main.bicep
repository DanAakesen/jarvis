targetScope = 'resourceGroup'

@description('The resource ID of the backend user-assigned managed identity created by bootstrap.')
param backendIdentityResourceId string

@description('The object ID of the jarvis-sql-admins Entra group created by bootstrap.')
param sqlAdminGroupObjectId string

@description('The display name of the SQL administrator group.')
param sqlAdminGroupName string = 'jarvis-sql-admins'

@description('The container image to run in the backend app. Empty skips the backend app; the deploy workflow uses this only before the registry holds the first backend image.')
param backendImage string = ''

@description('The Entra object ID of the hosted Jarvis agent. Empty keeps agent access disabled.')
param jarvisAgentObjectId string = ''

@description('The name of the separately provisioned managed Copilot comparison agent.')
param foundryCopilotAgentName string = ''
@description('The pinned version of the managed Copilot comparison agent.')
param foundryCopilotAgentVersion string = ''
@description('The SHA256 fingerprint of the managed Copilot comparison definition.')
param foundryCopilotDefinitionSha256 string = ''
@description('Receipt from an exact-target complete-policy canary. Empty keeps Copilot unavailable.')
param foundryCopilotPolicyCompatibility string = ''

@description('PI backend configuration captured from the existing app by the deploy workflow. Secure values are restored in Bicep so an ordinary revision cannot remove PI.')
@secure()
param piAgentConfiguration object

@description('The opt-in GPT-Live trial pair captured from the existing app by the deploy workflow: both deployment names, or {} for off. An ordinary revision keeps an enabled pair and never enables an unconfigured environment; Bicep creates neither deployment.')
param liveTrialConfiguration object = {}

@description('The non-secret GitHub App ID used by the backend to mint installation tokens.')
param githubAppId string = ''

@description('Explicitly qualified managed Factory runtime settings; preserved during ordinary deployments.')
param factorySandboxConfiguration object = {}

@description('Preserve native APNs delivery after the owner provisions the three protected APNs secrets and primary activates it.')
param nativePushEnabled bool = false

@description('Apple Maps Server API for routes and place searches without an iPhone. Turn on only after the owner stores the three apple-maps-* Key Vault secrets (infra/README.md#apple-maps-server-setup).')
param appleMapsServerEnabled bool = false

@description('Loose Ends inbox tools, capture endpoint and MCP server. Owner switch-on; apply migrations 0081 to 0085 first (docs/inbox-loop/acceptance.md).')
param inboxEnabled bool = false

@description('Loose Ends follow-up nudges, daily missed-capture audit and weekly review at eligible Background PI slots. Requires inboxEnabled and proactive checks.')
param inboxNudgesEnabled bool = false

@description('The public client ID reserved for Dan’s local PC bridge. Empty disables bridge sign-in.')
param pcBridgeClientId string = ''

@description('Client ID of the Entra app that guards the Azure MCP server of the PI agent (created by infra/setup-azure-mcp.ps1). Empty leaves the server out.')
param azureMcpClientId string = ''

@description('Azure MCP Server image. Pinned, so an update is a reviewed change.')
param azureMcpImage string = 'mcr.microsoft.com/azure-sdk/azure-mcp:3.0.0'

// Exact Azure MCP 3.0.0 tools exposed by the Jarvis server. Keep this list reviewed against the pinned image.
var azureMcpTools = [
  'subscription_list'
  'group_list'
  'group_resource_list'
  'containerapps_list'
  'storage_account_get'
  'storage_blob_container_get'
  'storage_blob_get'
  'storage_blob_container_create'
  'monitor_metrics_query'
  'monitor_metrics_batchquery'
  'monitor_metrics_definitions'
  'resourcehealth_availability-status_get'
  'resourcehealth_health-events_list'
  'workbooks_list'
  'workbooks_show'
  'workbooks_create'
  'workbooks_update'
]
@description('Dan’s IANA time zone used for Google Calendar day boundaries. Empty disables Google mail and calendar tools.')
param jarvisGoogleTimeZone string = ''

@description('Enable the vault mirror resources. The deploy workflow keeps this false until an image has been built.')
param vaultMirrorEnabled bool = false

@description('The digest-pinned vault mirror image. Empty keeps all vault mirror resources disabled.')
param vaultMirrorImage string = ''

@description('Whether the mirror writes changes back to Obsidian. Keep dry-run until the owner approves live writes.')
@allowed([
  'dry-run'
  'on'
])
param vaultMirrorWriteBack string = 'dry-run'

@description('Maximum changed files the vault mirror may process in one run.')
@minValue(1)
@maxValue(100)
param vaultMirrorMaxChanged int = 25

@description('Maximum deletions the vault mirror may process in one run.')
@minValue(0)
@maxValue(10)
param vaultMirrorMaxDeletes int = 3

@description('Turns on the event-driven proactive path (#1858): queue, rules, GPT-6.1 Terra reasoning and three interrupt tiers. Off by default; the 07:00 and 18:00 checks run either way.')
param proactiveEventsEnabled bool = false

@description('Requested GlobalStandard throughput allocation for GPT-6.1 Terra main chat. Azure validates model/SKU limits and subscription quota during normal deployment; this is not a reserved PTU purchase.')
@minValue(1)
param terraChatCapacity int

@description('Read access to retained backend diagnostics. Grant prepares the scoped role alone; enabled also configures the PI reader.')
@allowed(['off', 'grant', 'enabled'])
param backendLogAccess string = 'off'

@description('Private main-preflight inputs for fixed backend-identity authorization observations. Empty keeps probes off; these never enable log reads or assign roles.')
param backendLogProbeWorkspaceId string = ''
param backendLogProbePrincipalId string = ''
param backendLogProbeAppName string = ''
param backendLogProbeForeignWorkspaceId string = ''

@description('The subscription currency amount for the monthly resource group budget (600 DKK).')
param monthlyBudgetAmount int = 600

@description('Start of the budget period. Fixed, because Azure rejects changing the start date of an existing budget.')
param budgetStartDate string = '2026-10-01T00:00:00Z'

@description('Email addresses for Azure Monitor alerts and budget thresholds. Include Dan’s address; no phone actions are configured.')
param budgetContactEmails array

@description('14-digit UTC timestamp (yyyyMMddHHmmss); keep it unchanged for redeployments and choose a new value if the Foundry account is deleted.')
@minLength(14)
@maxLength(14)
param foundryNameTimestamp string

var suffix = uniqueString(resourceGroup().id)
var acrPullRoleId = '7f951dda-4ed3-4680-a7ca-43fe172d538d'
var blobDataContributorRoleId = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
var queueDataContributorRoleId = '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
var blobUserDelegatorRoleId = 'db58b8e5-c6ad-4a2a-8342-4190687cbf4a'
var keyVaultSecretsUserRoleId = '4633458b-17de-408a-b874-0445c86b69e6'
var monitoringMetricsPublisherRoleId = '3913510d-42f4-4e42-8a64-420c390055eb'
var costManagementReaderRoleId = '72fafb9e-0641-4937-9268-a91bfd8191a3'
// Custom role created by infra/bootstrap.ps1: the deploy identity cannot create role definitions (L54).
var backendAppScaleRoleId = '985158cb-2c3c-5b9b-bd65-897ed9be3e36'
var foundryUserRoleId = '53ca6127-db72-4b80-b1b0-d745d6d5456d'
var cognitiveServicesUserRoleId = 'a97b65f3-24c7-4388-baec-2e87135dc908'
var cognitiveServicesContributorRoleId = '25fbc0a9-bd7c-42a3-aa1a-3b75d497ee68'
var foundryDeploymentReaderRoleId = 'acdd72a7-3385-48ef-bd42-f606fba81ae7'
var contributorRoleId = 'b24988ac-6180-42a0-ab88-20f7382dd24c'
var foundryAccountName = 'jarvis-${foundryNameTimestamp}-${suffix}'
var backendAppName = 'ca-jarvis-backend-${suffix}'
var deployBackendApp = !empty(backendImage)
var deployAzureMcp = !empty(azureMcpClientId)
var azureMcpAppName = 'ca-jarvis-azmcp-${suffix}'
var azureMcpToolArgs = [for tool in azureMcpTools: ['--tool', tool]]
var azureMcpArgs = flatten(concat([
  [
    '--transport'
    'http'
    '--outgoing-auth-strategy'
    'UseHostingEnvironmentIdentity'
  ]
], azureMcpToolArgs))
var deployVaultMirror = vaultMirrorEnabled && !empty(vaultMirrorImage)
var piAgentConfigured = !empty(piAgentConfiguration.agentName) && !empty(piAgentConfiguration.mcpSecret)
var piGithubConfigured = !empty(piAgentConfiguration.githubToken) && !empty(piAgentConfiguration.githubFingerprint)
var piAzureConfigured = !empty(piAgentConfiguration.azureMcpUrl) && !empty(piAgentConfiguration.azureMcpClientId)
var liveTrialConfigured = !empty(liveTrialConfiguration.?deployment) && !empty(liveTrialConfiguration.?backendDeployment)

resource backendIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: last(split(backendIdentityResourceId, '/'))
}

resource vaultMirrorIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = if (deployVaultMirror) {
  name: 'id-jarvis-vault-mirror-${suffix}'
  location: resourceGroup().location
  tags: {
    project: 'jarvis'
  }
}

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'law-jarvis-${suffix}'
  location: resourceGroup().location
  tags: {
    project: 'jarvis'
  }
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
    publicNetworkAccessForIngestion: 'Enabled'
    publicNetworkAccessForQuery: 'Enabled'
  }
}

// Restrict the data action to the backend's console rows. Other actions on this role read workspace metadata.
var logDataReaderRoleId = '3b03c2da-16b3-4a49-8834-0f8130efdd3b'
resource backendLogReaderAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (backendLogAccess != 'off') {
  name: guid(logAnalytics.id, backendIdentity.id, logDataReaderRoleId)
  scope: logAnalytics
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', logDataReaderRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
    conditionVersion: '2.0'
    condition: '(!(ActionMatches{\'Microsoft.OperationalInsights/workspaces/tables/data/read\'}) OR (@Resource[Microsoft.OperationalInsights/workspaces/tables:name] StringEquals \'ContainerAppConsoleLogs_CL\' AND @Resource[Microsoft.OperationalInsights/workspaces/tables/record:ContainerAppName_s<$key_case_sensitive$>] StringEquals \'${backendAppName}\'))'
  }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: 'appi-jarvis-${suffix}'
  location: resourceGroup().location
  kind: 'web'
  tags: {
    project: 'jarvis'
  }
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logAnalytics.id
  }
}

resource alertActionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'jarvis-alerts'
  location: 'global'
  tags: {
    project: 'jarvis'
  }
  properties: {
    groupShortName: 'Jarvis'
    enabled: true
    emailReceivers: [for (emailAddress, index) in budgetContactEmails: {
      name: 'Recipient ${index + 1}'
      emailAddress: emailAddress
      useCommonAlertSchema: true
    }]
  }
}

resource budgetReaderAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(resourceGroup().id, backendIdentity.id, costManagementReaderRoleId)
  scope: resourceGroup()
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', costManagementReaderRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: 'kv-jarvis-${suffix}'
  location: resourceGroup().location
  tags: {
    project: 'jarvis'
  }
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    enabledForDeployment: false
    enabledForDiskEncryption: false
    enabledForTemplateDeployment: false
    publicNetworkAccess: 'Enabled'
    accessPolicies: []
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'stjarvis${suffix}'
  location: resourceGroup().location
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  tags: {
    project: 'jarvis'
  }
  properties: {
    accessTier: 'Hot'
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: 'Allow'
      ipRules: []
      virtualNetworkRules: []
    }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource queueService 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource artifactsContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'artifacts'
  properties: {
    publicAccess: 'None'
  }
}

resource logsContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'logs'
  properties: {
    publicAccess: 'None'
  }
}

resource taskEventsContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'task-events'
  properties: {
    publicAccess: 'None'
  }
}

resource vaultMirrorStateContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (deployVaultMirror) {
  parent: blobService
  name: 'vault-mirror-state'
  properties: {
    publicAccess: 'None'
  }
}

resource vaultMirrorStatusContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (deployVaultMirror) {
  parent: blobService
  name: 'vault-mirror-status'
  properties: {
    publicAccess: 'None'
  }
}

resource runnerMetadataContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'runner-metadata'
  properties: {
    publicAccess: 'None'
  }
}

resource blobDataAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, backendIdentity.id, blobDataContributorRoleId)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataContributorRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource backendQueueDataAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(queueService.id, backendIdentity.id, queueDataContributorRoleId)
  scope: queueService
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', queueDataContributorRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource blobUserDelegatorAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, backendIdentity.id, blobUserDelegatorRoleId)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobUserDelegatorRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: 'crjarvis${suffix}'
  location: resourceGroup().location
  sku: {
    name: 'Basic'
  }
  tags: {
    project: 'jarvis'
  }
  properties: {
    adminUserEnabled: false
    publicNetworkAccess: 'Enabled'
  }
}

resource acrPullAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, backendIdentity.id, acrPullRoleId)
  scope: registry
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', acrPullRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource vaultMirrorAcrPullAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployVaultMirror) {
  name: guid(registry.id, vaultMirrorIdentity!.id, acrPullRoleId)
  scope: registry
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', acrPullRoleId)
    principalId: vaultMirrorIdentity!.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource vaultMirrorKeyVaultSecretsAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployVaultMirror) {
  name: guid(keyVault.id, vaultMirrorIdentity!.id, keyVaultSecretsUserRoleId)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', keyVaultSecretsUserRoleId)
    principalId: vaultMirrorIdentity!.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource vaultMirrorStateBlobAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployVaultMirror) {
  name: guid(vaultMirrorStateContainer.id, vaultMirrorIdentity!.id, blobDataContributorRoleId)
  scope: vaultMirrorStateContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataContributorRoleId)
    principalId: vaultMirrorIdentity!.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource vaultMirrorStatusBlobAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployVaultMirror) {
  name: guid(vaultMirrorStatusContainer.id, vaultMirrorIdentity!.id, blobDataContributorRoleId)
  scope: vaultMirrorStatusContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataContributorRoleId)
    principalId: vaultMirrorIdentity!.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource foundryAccount 'Microsoft.CognitiveServices/accounts@2025-06-01' = {
  name: foundryAccountName
  location: resourceGroup().location
  identity: {
    type: 'SystemAssigned'
  }
  sku: {
    name: 'S0'
  }
  kind: 'AIServices'
  tags: {
    project: 'jarvis'
  }
  properties: {
    customSubDomainName: foundryAccountName
    publicNetworkAccess: 'Enabled'
    allowProjectManagement: true
    disableLocalAuth: true
  }
}

resource backendFoundrySpeechUserAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(foundryAccount.id, backendIdentity.id, cognitiveServicesUserRoleId)
  scope: foundryAccount
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', cognitiveServicesUserRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource backendFoundryDeploymentReaderAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(foundryAccount.id, backendIdentity.id, foundryDeploymentReaderRoleId)
  scope: foundryAccount
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', foundryDeploymentReaderRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource backendFoundryDeploymentContributorAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(foundryAccount.id, backendIdentity.id, cognitiveServicesContributorRoleId)
  scope: foundryAccount
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', cognitiveServicesContributorRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource foundryProject 'Microsoft.CognitiveServices/accounts/projects@2025-04-01-preview' = {
  parent: foundryAccount
  name: 'jarvis-${foundryNameTimestamp}'
  location: resourceGroup().location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    displayName: 'Jarvis'
    description: 'Jarvis production project'
  }
}

resource backendFoundryUserAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(foundryProject.id, backendIdentity.id, foundryUserRoleId)
  scope: foundryProject
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', foundryUserRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// Foundry allows one operation at a time per account: create the project first,
// then each model deployment in turn (the first deploy failed with RequestConflict).
resource gptRealtime21Deployment 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundryAccount
  name: 'gpt-realtime-2.1'
  dependsOn: [
    foundryProject
  ]
  sku: {
    name: 'GlobalStandard'
    capacity: 10
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: 'gpt-realtime-2.1'
      version: '2026-07-07'
    }
  }
}

resource maiTranscribe2StreamingDeployment 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundryAccount
  name: 'MAI-Transcribe-2-Streaming'
  dependsOn: [
    gptRealtime21Deployment
  ]
  sku: {
    name: 'GlobalStandard'
    capacity: 10
  }
  properties: {
    model: {
      format: 'Microsoft'
      name: 'MAI-Transcribe-2-Streaming'
      version: '2026-08-06'
    }
  }
}

resource memoryEmbeddingDeployment 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundryAccount
  name: 'text-embedding-3-small'
  dependsOn: [
    maiTranscribe2StreamingDeployment
  ]
  sku: {
    name: 'GlobalStandard'
    // Memory capture, search and vault backfills embed in bursts (L91, L119); billing is per token.
    capacity: 150
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: 'text-embedding-3-small'
      version: '1'
    }
  }
}

resource memoryEmbeddingLargeDeployment 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundryAccount
  name: 'text-embedding-3-large'
  dependsOn: [
    memoryEmbeddingDeployment
  ]
  sku: {
    name: 'GlobalStandard'
    capacity: 150
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: 'text-embedding-3-large'
      version: '1'
    }
  }
}

// Current Luna deployment for bounded work.
resource gpt6LunaVisionDeployment 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundryAccount
  name: 'gpt-6-luna'
  dependsOn: [
    memoryEmbeddingLargeDeployment
  ]
  sku: {
    name: 'GlobalStandard'
    capacity: 300
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: 'gpt-6-luna'
      version: '2026-09-22'
    }
  }
}

// Main-chat option/default requested 27 October. Request the established chat
// throughput allocation; normal main-only Deploy validates Azure acceptance.
resource gpt61TerraChatDeployment 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundryAccount
  name: 'gpt-6.1-terra'
  dependsOn: [
    gpt6LunaVisionDeployment
  ]
  sku: {
    name: 'GlobalStandard'
    capacity: terraChatCapacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: 'gpt-6.1-terra'
      version: '2026-10-26'
    }
  }
}

// Alternative decision provider (Dan's choice, 10 October): selectable in Settings next to Jev. The deployment
// name cannot contain "microsoft" (reserved word). Quota for this model is 60 requests per minute.
// Kept intact for rollback while decision-1.1 serves Microsoft-Decision-1.1.
resource decision1Deployment 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundryAccount
  name: 'decision-1'
  dependsOn: [
    gpt61TerraChatDeployment
  ]
  sku: {
    name: 'GlobalStandard'
    capacity: 60
  }
  properties: {
    model: {
      format: 'Microsoft'
      name: 'Microsoft-Decision-1'
      version: '1'
    }
  }
}

// Upgraded Microsoft Decision target (replaces deprecating Microsoft-Decision-1; decision-1 remains intact for rollback).
// Deployment name cannot contain "microsoft" (reserved word). Retains capacity 60 on GlobalStandard.
resource decision11Deployment 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundryAccount
  name: 'decision-1.1'
  dependsOn: [
    decision1Deployment
  ]
  sku: {
    name: 'GlobalStandard'
    capacity: 60
  }
  properties: {
    model: {
      format: 'Microsoft'
      name: 'Microsoft-Decision-1.1'
      version: '1'
    }
  }
}

resource foundryAcrPullAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, foundryProject.id, acrPullRoleId)
  scope: registry
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', acrPullRoleId)
    principalId: foundryProject.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource foundryAppInsightsAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(appInsights.id, foundryProject.id, monitoringMetricsPublisherRoleId)
  scope: appInsights
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', monitoringMetricsPublisherRoleId)
    principalId: foundryProject.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource foundryAcrConnection 'Microsoft.CognitiveServices/accounts/projects/connections@2025-04-01-preview' = {
  parent: foundryProject
  name: 'container-registry'
  properties: {
    category: 'ContainerRegistry'
    target: registry.properties.loginServer
    authType: 'None'
    metadata: {
      ResourceId: registry.id
    }
  }
}

resource foundryAppInsightsConnection 'Microsoft.CognitiveServices/accounts/projects/connections@2025-04-01-preview' = {
  parent: foundryProject
  name: 'application-insights'
  properties: {
    category: 'AppInsights'
    target: appInsights.id
    authType: any('ProjectManagedIdentity')
    metadata: {
      ResourceId: appInsights.id
      ApplicationInsightsConnectionString: appInsights.properties.ConnectionString
    }
  }
}

resource keyVaultSecretsAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, backendIdentity.id, keyVaultSecretsUserRoleId)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', keyVaultSecretsUserRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource sqlServer 'Microsoft.Sql/servers@2021-11-01' = {
  name: 'sql-jarvis-${suffix}'
  location: resourceGroup().location
  tags: {
    project: 'jarvis'
  }
  properties: {
    version: '12.0'
    minimalTlsVersion: '1.2'
    publicNetworkAccess: 'Enabled'
    // A new server needs an administrator at creation; without a SQL login that must be
    // the Entra admin with Entra-only authentication (first deploy: InvalidParameterValue Login).
    administrators: {
      administratorType: 'ActiveDirectory'
      azureADOnlyAuthentication: true
      login: sqlAdminGroupName
      principalType: 'Group'
      sid: sqlAdminGroupObjectId
      tenantId: subscription().tenantId
    }
  }
}

resource sqlAdministrator 'Microsoft.Sql/servers/administrators@2021-11-01' = {
  parent: sqlServer
  name: 'ActiveDirectory'
  properties: {
    administratorType: 'ActiveDirectory'
    login: sqlAdminGroupName
    sid: sqlAdminGroupObjectId
    tenantId: subscription().tenantId
  }
}

resource sqlEntraOnlyAuthentication 'Microsoft.Sql/servers/azureADOnlyAuthentications@2021-11-01' = {
  parent: sqlServer
  name: 'Default'
  properties: {
    azureADOnlyAuthentication: true
  }
  dependsOn: [
    sqlAdministrator
  ]
}

resource sqlAzureServicesFirewall 'Microsoft.Sql/servers/firewallRules@2021-11-01' = {
  parent: sqlServer
  name: 'AllowAzureServices'
  properties: {
    startIpAddress: '0.0.0.0'
    endIpAddress: '0.0.0.0'
  }
}

resource sqlDatabase 'Microsoft.Sql/servers/databases@2025-01-01' = {
  parent: sqlServer
  name: 'jarvis'
  location: resourceGroup().location
  // A small fixed DTU tier: the backend and the 10-minute mirror job keep the database busy, so
  // serverless never paused and billed vCore time around the clock (about 61 DKK a day).
  sku: {
    name: 'S0'
    tier: 'Standard'
  }
  tags: {
    project: 'jarvis'
  }
  properties: {
    maxSizeBytes: 10737418240
  }
}

resource containerAppsEnvironment 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: 'cae-jarvis-${suffix}'
  location: resourceGroup().location
  tags: {
    project: 'jarvis'
  }
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}

resource backendApp 'Microsoft.App/containerApps@2024-03-01' = if (deployBackendApp) {
  name: backendAppName
  location: resourceGroup().location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${backendIdentity.id}': {}
    }
  }
  tags: {
    project: 'jarvis'
  }
  properties: {
    managedEnvironmentId: containerAppsEnvironment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 3000
        transport: 'auto'
        allowInsecure: false
      }
      registries: [
        {
          server: registry.properties.loginServer
          identity: backendIdentity.id
        }
      ]
      secrets: concat(nativePushEnabled ? [
        {
          name: 'apns-team-id'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/apns-team-id'
          identity: backendIdentity.id
        }
        {
          name: 'apns-key-id'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/apns-key-id'
          identity: backendIdentity.id
        }
        {
          name: 'apns-signing-key'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/apns-signing-key'
          identity: backendIdentity.id
        }
      ] : [], appleMapsServerEnabled ? [
        {
          name: 'apple-maps-team-id'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/apple-maps-team-id'
          identity: backendIdentity.id
        }
        {
          name: 'apple-maps-key-id'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/apple-maps-key-id'
          identity: backendIdentity.id
        }
        {
          name: 'apple-maps-private-key'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/apple-maps-private-key'
          identity: backendIdentity.id
        }
      ] : [], piAgentConfigured ? [
        {
          name: 'pi-mcp-secret'
          value: piAgentConfiguration.mcpSecret
        }
      ] : [], piGithubConfigured ? [
        {
          name: 'pi-github-token'
          value: piAgentConfiguration.githubToken
        }
      ] : [], [
        {
          name: 'tavily-api-key'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/tavily-api-key'
          identity: backendIdentity.id
        }
      ])
    }
    template: {
      scale: {
        minReplicas: 1
        maxReplicas: 1
      }
      containers: [
        {
          name: 'backend'
          image: backendImage
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          env: concat([
            {
              name: 'STATIC_WEB_APP_ORIGIN'
              value: 'https://${staticWebApp.properties.defaultHostname}'
            }
            {
              name: 'JARVIS_PUSH_ENABLED'
              value: 'true'
            }
            {
              name: 'JARVIS_BILLING_SUBSCRIPTION'
              value: subscription().subscriptionId
            }
            {
              name: 'JARVIS_BILLING_RESOURCE_GROUP'
              value: resourceGroup().name
            }
            {
              name: 'JARVIS_PROACTIVE_ENABLED'
              value: 'true'
            }
            {
              name: 'JARVIS_PROACTIVE_TODO_WRITES_ENABLED'
              value: 'true'
            }
            {
              name: 'JARVIS_PROACTIVE_ALERTS_ENABLED'
              value: 'true'
            }
            {
              name: 'JARVIS_INBOX_ENABLED'
              value: inboxEnabled ? 'true' : 'false'
            }
            {
              name: 'JARVIS_INBOX_NUDGES_ENABLED'
              value: inboxNudgesEnabled ? 'true' : 'false'
            }
            {
              name: 'JARVIS_PROACTIVE_EVENTS_ENABLED'
              value: proactiveEventsEnabled ? 'true' : 'false'
            }
            {
              name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
              value: appInsights.properties.ConnectionString
            }
            {
              name: 'FOUNDRY_ADMIN_ENDPOINT'
              value: 'https://${foundryAccount.name}.services.ai.azure.com/api/projects/${foundryProject.name}'
            }
            {
              name: 'FOUNDRY_RUNTIME_ENDPOINT'
              value: 'https://${foundryAccount.name}.cognitiveservices.azure.com/api/projects/${foundryProject.name}'
            }
            {
              name: 'JARVIS_BACKEND_LOGS_ENABLED'
              value: backendLogAccess == 'enabled' ? 'true' : 'false'
            }
            {
              name: 'JARVIS_BACKEND_LOGS_WORKSPACE_ID'
              value: logAnalytics.properties.customerId
            }
            {
              name: 'JARVIS_BACKEND_LOGS_APP_NAME'
              value: backendAppName
            }
            {
              name: 'JARVIS_BACKEND_LOGS_PROBE_WORKSPACE_ID'
              value: backendLogProbeWorkspaceId
            }
            {
              name: 'JARVIS_BACKEND_LOGS_PROBE_PRINCIPAL_ID'
              value: backendLogProbePrincipalId
            }
            {
              name: 'JARVIS_BACKEND_LOGS_PROBE_APP_NAME'
              value: backendLogProbeAppName
            }
            {
              name: 'JARVIS_BACKEND_LOGS_PROBE_FOREIGN_WORKSPACE_ID'
              value: backendLogProbeForeignWorkspaceId
            }
            {
              name: 'FOUNDRY_ACCOUNT_RESOURCE_ID'
              value: foundryAccount.id
            }
            {
              name: 'SQL_SERVER'
              value: sqlServer.properties.fullyQualifiedDomainName
            }
            {
              name: 'SQL_DATABASE'
              value: sqlDatabase.name
            }
            ...map(items(factorySandboxConfiguration), setting => {
              name: setting.key
              value: string(setting.value)
            })
            {
              name: 'TASK_EVENT_ARCHIVE_STORAGE_ACCOUNT'
              value: storage.name
            }
            {
              name: 'KEY_VAULT_URI'
              value: keyVault.properties.vaultUri
            }
            {
              name: 'SQL_MANAGED_IDENTITY_CLIENT_ID'
              value: backendIdentity.properties.clientId
            }
            {
              name: 'KEY_VAULT_URI'
              value: keyVault.properties.vaultUri
            }
            {
              name: 'FOUNDRY_PROJECT_ENDPOINT'
              value: 'https://${foundryAccount.name}.services.ai.azure.com/api/projects/${foundryProject.name}'
            }
            {
              name: 'JARVIS_CHAT_AGENT_NAME'
              value: 'jarvis'
            }
            {
              name: 'JARVIS_MEMORY_EMBEDDING_DEPLOYMENT_NAME'
              value: memoryEmbeddingDeployment.name
            }
            {
              name: 'JARVIS_VOICE_DEPLOYMENT_NAME'
              value: gptRealtime21Deployment.name
            }
            {
              name: 'JARVIS_VOICE_TRANSCRIPTION_MODEL'
              value: maiTranscribe2StreamingDeployment.name
            }
            {
              name: 'JARVIS_DECISION_DEPLOYMENT_NAME'
              value: decision11Deployment.name
            }
            {
              name: 'JARVIS_VOICE_STARTUP_GREETING'
              value: contains(piAgentConfiguration, 'voiceStartupGreeting') && !empty(piAgentConfiguration.voiceStartupGreeting) ? piAgentConfiguration.voiceStartupGreeting : 'true'
            }
            {
              name: 'BACKEND_CONTAINER_APP_RESOURCE_ID'
              value: resourceId('Microsoft.App/containerApps', 'ca-jarvis-backend-${suffix}')
            }
            {
              name: 'JARVIS_MONTHLY_BUDGET_RESOURCE_ID'
              value: monthlyBudget.id
            }
            {
              name: 'FOUNDRY_RUNNER_AGENT_NAME'
              value: 'jarvis-runner-base-1x2'
            }
            {
              // Backend half of the Health switch; the web half is VITE_HEALTH_ENABLED in deploy.yml. To turn Health off, revert the whole change or set both to 'false' and update health/default-off.test.ts in the same commit.
              name: 'JARVIS_HEALTH_ENABLED'
              value: 'true'
            }
            {
              // Authorized activation for the existing SQL-backed upload path. Roll back by setting this to 'false' and updating its enabled-switch test in the same commit; retained hashes and data stay untouched.
              name: 'JARVIS_HEALTH_UPLOAD_ENABLED'
              value: 'true'
            }
            {
              // Enabled on 23 October 2026 with the owner's explicit approval. To disable, set this to 'false' and update the pin test in the same reviewed change; the next backend start then attempts to revoke every stored session.
              name: 'JARVIS_OWNER_SESSION_ENABLED'
              value: 'true'
            }
          ], piAgentConfigured ? [
            {
              name: 'JARVIS_PI_AGENT_NAME'
              value: piAgentConfiguration.agentName
            }
            {
              name: 'JARVIS_PI_MCP_SECRET'
              secretRef: 'pi-mcp-secret'
            }
          ] : [], piGithubConfigured ? [
            {
              name: 'JARVIS_PI_GITHUB_TOKEN'
              secretRef: 'pi-github-token'
            }
            {
              name: 'JARVIS_PI_GITHUB_FP'
              value: piAgentConfiguration.githubFingerprint
            }
          ] : [], piAzureConfigured ? [
            {
              name: 'JARVIS_PI_AZURE_MCP_URL'
              value: piAgentConfiguration.azureMcpUrl
            }
            {
              name: 'JARVIS_PI_AZURE_MCP_CLIENT_ID'
              value: piAgentConfiguration.azureMcpClientId
            }
          ] : [], !empty(piAgentConfiguration.monthlyCapDkk) ? [
            {
              name: 'JARVIS_PI_MONTHLY_CAP_DKK'
              value: piAgentConfiguration.monthlyCapDkk
            }
          ] : [], contains(piAgentConfiguration, 'voiceAgentName') && !empty(piAgentConfiguration.voiceAgentName) ? [
            {
              name: 'JARVIS_VOICE_AGENT_NAME'
              value: piAgentConfiguration.voiceAgentName
            }
          ] : [], liveTrialConfigured ? [
            {
              name: 'JARVIS_LIVE_TRIAL_DEPLOYMENT'
              value: liveTrialConfiguration.deployment
            }
            {
              name: 'JARVIS_LIVE_TRIAL_BACKEND_DEPLOYMENT'
              value: liveTrialConfiguration.backendDeployment
            }
          ] : [], empty(foundryCopilotAgentName) ? [] : [
            {
              name: 'FOUNDRY_COPILOT_AGENT_NAME'
              value: foundryCopilotAgentName
            }
            {
              name: 'FOUNDRY_COPILOT_AGENT_VERSION'
              value: foundryCopilotAgentVersion
            }
            {
              name: 'FOUNDRY_COPILOT_DEFINITION_SHA256'
              value: foundryCopilotDefinitionSha256
            }
            {
              name: 'FOUNDRY_COPILOT_POLICY_COMPATIBILITY'
              value: foundryCopilotPolicyCompatibility
            }
          ], nativePushEnabled ? [
            { name: 'JARVIS_APPROVAL_NOTIFICATIONS_ENABLED', value: 'true' }
            { name: 'JARVIS_ACTIVITYKIT_ENABLED', value: 'true' }
            { name: 'APNS_ENVIRONMENT', value: 'production' }
            { name: 'APNS_TEAM_ID', secretRef: 'apns-team-id' }
            { name: 'APNS_KEY_ID', secretRef: 'apns-key-id' }
            { name: 'APNS_SIGNING_KEY', secretRef: 'apns-signing-key' }
          ] : [], appleMapsServerEnabled ? [
            { name: 'APPLE_MAPS_TEAM_ID', secretRef: 'apple-maps-team-id' }
            { name: 'APPLE_MAPS_KEY_ID', secretRef: 'apple-maps-key-id' }
            { name: 'APPLE_MAPS_PRIVATE_KEY', secretRef: 'apple-maps-private-key' }
          ] : [], [
            { name: 'TAVILY_API_KEY', secretRef: 'tavily-api-key' }
          ], empty(jarvisAgentObjectId) ? [] : [
            {
              name: 'ENTRA_JARVIS_AGENT_OBJECT_ID'
              value: jarvisAgentObjectId
            }
          ], empty(githubAppId) ? [] : [
            {
              name: 'GITHUB_APP_ID'
              value: githubAppId
            }
          ], empty(pcBridgeClientId) ? [] : [
            {
              name: 'ENTRA_PC_BRIDGE_CLIENT_ID'
              value: pcBridgeClientId
            }
          ], empty(jarvisGoogleTimeZone) ? [] : [
            {
              name: 'JARVIS_GOOGLE_TIME_ZONE'
              value: jarvisGoogleTimeZone
            }
          ])
          // Startup applies migrations before listening and may wait for the serverless database to resume (300-second deadline).
          probes: [
            {
              type: 'Startup'
              httpGet: {
                path: '/health'
                port: 3000
              }
              initialDelaySeconds: 10
              periodSeconds: 30
              timeoutSeconds: 5
              failureThreshold: 10
            }
            {
              type: 'Liveness'
              httpGet: {
                path: '/health'
                port: 3000
              }
              periodSeconds: 30
              timeoutSeconds: 5
              failureThreshold: 3
            }
            {
              type: 'Readiness'
              httpGet: {
                path: '/health'
                port: 3000
              }
              periodSeconds: 10
              timeoutSeconds: 5
              failureThreshold: 3
            }
          ]
        }
      ]
    }
  }
  dependsOn: [
    acrPullAssignment
    blobDataAssignment
    blobUserDelegatorAssignment
    taskEventsContainer
    backendLogReaderAssignment
    backendFoundrySpeechUserAssignment
    backendFoundryDeploymentReaderAssignment
    backendFoundryDeploymentContributorAssignment
  ]
}

resource backendAppScaleAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployBackendApp) {
  name: guid(backendApp.id, backendIdentity.id, backendAppScaleRoleId)
  scope: backendApp
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', backendAppScaleRoleId)
    principalId: backendIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// Azure MCP server for the PI agent. Scales to zero, so it costs nothing while PI does not use Azure. Incoming calls need an
// Entra token with the app role only the Foundry project's identity holds; outgoing calls use this app's own identity, which
// has the Contributor role on this resource group. Widening beyond this resource group is the owner's call.
resource azureMcpApp 'Microsoft.App/containerApps@2024-03-01' = if (deployAzureMcp) {
  name: azureMcpAppName
  location: resourceGroup().location
  tags: {
    project: 'jarvis'
    purpose: 'azure-mcp'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    managedEnvironmentId: containerAppsEnvironment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8080
        allowInsecure: false
        transport: 'http'
        traffic: [
          {
            weight: 100
            latestRevision: true
          }
        ]
      }
    }
    template: {
      containers: [
        {
          name: 'azure-mcp'
          image: azureMcpImage
          // The image's entry point already runs `server start`. Never add the flag that disables incoming authentication.
          args: azureMcpArgs
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          env: [
            {
              name: 'ASPNETCORE_ENVIRONMENT'
              value: 'Production'
            }
            {
              name: 'ASPNETCORE_URLS'
              value: 'http://+:8080'
            }
            {
              name: 'AZURE_TOKEN_CREDENTIALS'
              value: 'managedidentitycredential'
            }
            {
              name: 'AZURE_MCP_INCLUDE_PRODUCTION_CREDENTIALS'
              value: 'true'
            }
            {
              name: 'AZURE_MCP_COLLECT_TELEMETRY'
              value: 'false'
            }
            {
              name: 'AzureAd__Instance'
              value: environment().authentication.loginEndpoint
            }
            {
              name: 'AzureAd__TenantId'
              value: tenant().tenantId
            }
            {
              name: 'AzureAd__ClientId'
              value: azureMcpClientId
            }
            // TLS ends at the Container Apps ingress; the server only sees plain HTTP inside the pod.
            {
              name: 'AZURE_MCP_DANGEROUSLY_DISABLE_HTTPS_REDIRECTION'
              value: 'true'
            }
            {
              name: 'AZURE_MCP_DANGEROUSLY_ENABLE_FORWARDED_HEADERS'
              value: 'true'
            }
          ]
        }
      ]
      scale: {
        minReplicas: 0
        maxReplicas: 1
        rules: [
          {
            name: 'http'
            http: {
              metadata: {
                concurrentRequests: '10'
              }
            }
          }
        ]
      }
    }
  }
}

resource azureMcpContributorAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployAzureMcp) {
  name: guid(resourceGroup().id, azureMcpAppName, contributorRoleId)
  scope: resourceGroup()
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', contributorRoleId)
    principalId: azureMcpApp!.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource azureMcpBlobDataAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployAzureMcp) {
  name: guid(storage.id, azureMcpApp!.id, blobDataContributorRoleId)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataContributorRoleId)
    principalId: azureMcpApp!.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource vaultMirrorJob 'Microsoft.App/jobs@2024-03-01' = if (deployVaultMirror) {
  name: 'job-jarvis-vault-mirror'
  location: resourceGroup().location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${vaultMirrorIdentity.id}': {}
    }
  }
  tags: {
    project: 'jarvis'
  }
  properties: {
    environmentId: containerAppsEnvironment.id
    configuration: {
      triggerType: 'Schedule'
      replicaTimeout: 480
      replicaRetryLimit: 0
      scheduleTriggerConfig: {
        cronExpression: '*/10 * * * *'
        parallelism: 1
        replicaCompletionCount: 1
      }
      registries: [
        {
          server: registry.properties.loginServer
          identity: vaultMirrorIdentity.id
        }
      ]
    }
    template: {
      containers: [
        {
          name: 'vault-mirror'
          image: vaultMirrorImage
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: [
            {
              name: 'KEY_VAULT_URI'
              value: keyVault.properties.vaultUri
            }
            {
              name: 'AZURE_CLIENT_ID'
              value: vaultMirrorIdentity!.properties.clientId
            }
            {
              name: 'GITHUB_APP_ID'
              value: githubAppId
            }
            {
              name: 'VAULT_MIRROR_STORAGE_URL'
              value: 'https://${storage.name}.blob.${environment().suffixes.storage}'
            }
            {
              name: 'VAULT_MIRROR_WRITE_BACK'
              value: vaultMirrorWriteBack
            }
            {
              name: 'VAULT_MIRROR_MAX_CHANGED'
              value: string(vaultMirrorMaxChanged)
            }
            {
              name: 'VAULT_MIRROR_MAX_DELETES'
              value: string(vaultMirrorMaxDeletes)
            }
          ]
        }
      ]
    }
  }
  dependsOn: [
    vaultMirrorAcrPullAssignment
    vaultMirrorKeyVaultSecretsAssignment
    vaultMirrorStateBlobAssignment
    vaultMirrorStatusBlobAssignment
  ]
}

resource staticWebApp 'Microsoft.Web/staticSites@2022-09-01' = {
  name: 'swa-jarvis-${suffix}'
  location: 'westeurope'
  sku: {
    name: 'Free'
    tier: 'Free'
  }
  tags: {
    project: 'jarvis'
  }
  properties: {}
}

resource monthlyBudget 'Microsoft.Consumption/budgets@2019-10-01' = {
  name: 'jarvis-monthly'
  scope: resourceGroup()
  properties: {
    amount: monthlyBudgetAmount
    category: 'Cost'
    timeGrain: 'Monthly'
    timePeriod: {
      startDate: budgetStartDate
    }
    notifications: {
      Actual_GreaterThan_80_Percent: {
        enabled: true
        operator: 'GreaterThan'
        threshold: 80
        thresholdType: 'Actual'
        contactEmails: []
        contactGroups: [
          alertActionGroup.id
        ]
        contactRoles: []
      }
      Actual_GreaterThan_100_Percent: {
        enabled: true
        operator: 'GreaterThan'
        threshold: 100
        thresholdType: 'Actual'
        contactEmails: []
        contactGroups: [
          alertActionGroup.id
        ]
        contactRoles: []
      }
    }
  }
}

output backendAppName string = deployBackendApp ? backendApp.name : ''
output backendFqdn string = deployBackendApp ? backendApp!.properties.configuration.ingress.fqdn : ''
output applicationInsightsConnectionString string = appInsights.properties.ConnectionString
output containerRegistryName string = registry.name
output containerRegistryLoginServer string = registry.properties.loginServer
output azureMcpUrl string = deployAzureMcp ? 'https://${azureMcpApp!.properties.configuration.ingress.fqdn}' : ''
output azureMcpPrincipalId string = deployAzureMcp ? azureMcpApp!.identity.principalId : ''
output foundryProjectPrincipalId string = foundryProject.identity.principalId
// The backend calls the Azure MCP server with this identity (setup-azure-mcp.ps1 grants it the server's app role).
output backendIdentityPrincipalId string = backendIdentity.properties.principalId
output foundryAccountName string = foundryAccount.name
output foundryProjectName string = foundryProject.name
output foundryAdminEndpoint string = 'https://${foundryAccount.name}.services.ai.azure.com/api/projects/${foundryProject.name}'
output foundryRuntimeEndpoint string = 'https://${foundryAccount.name}.cognitiveservices.azure.com/api/projects/${foundryProject.name}'
output sqlServerName string = sqlServer.name
output databaseName string = sqlDatabase.name
output storageAccountName string = storage.name
output keyVaultName string = keyVault.name
output staticWebAppName string = staticWebApp.name
output staticWebAppHostname string = staticWebApp.properties.defaultHostname
