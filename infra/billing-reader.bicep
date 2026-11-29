targetScope = 'subscription'

@description('Principal ID of the existing Jarvis backend managed identity.')
param backendPrincipalId string

var costManagementReader = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '72fafb9e-0641-4937-9268-a91bfd8191a3')

resource billingReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(subscription().id, backendPrincipalId, costManagementReader)
  properties: {
    principalId: backendPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: costManagementReader
  }
}
