import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { AuthConfig } from './config.js';
import { ConfigurationError } from '../configuration-error.js';

export interface UserPrincipal { objectId: string; tenantId: string; displayName: string }
export interface AgentPrincipal { kind: 'jarvis-agent'; objectId: string; tenantId: string }
export interface RunnerPrincipal { kind: 'jarvis-runner'; objectId: string; tenantId: string }
export interface PhoneEventGridPrincipal { kind: 'jarvis-phone-event-grid'; objectId: string; tenantId: string }
export interface DeployPrincipal { kind: 'jarvis-deploy'; objectId: string; tenantId: string }
export const healthNutritionScopes = { read: 'Daily.Nutrition.Read', write: 'Daily.Nutrition.Write' } as const;
export interface HealthConnectorPrincipal {
  kind: 'jarvis-daily-connector'; objectId: string; tenantId: string; clientId: string;
  scopes: readonly (typeof healthNutritionScopes[keyof typeof healthNutritionScopes])[];
}
type Principal = UserPrincipal | AgentPrincipal | RunnerPrincipal |
  PhoneEventGridPrincipal | DeployPrincipal | HealthConnectorPrincipal;
export type TokenVerifier = (token: string) =>
  Promise<Principal>;
export const agentToolsRole = 'Jarvis.Tools';
export const runnerEventsRole = 'Jarvis.Runner.Events';
const azureManagementAudience = 'https://management.azure.com/';
/**
 * Entra app registration of the retired tray bridge (#2280). Its delegated tokens for Dan would otherwise pass as
 * the owner now that the bridge route is gone. The id is denied here, not in configuration, so the denial holds
 * with no setting and whether or not the registration still exists in Entra.
 */
export const retiredPcBridgeClientId = '611a3cb7-59d2-45c0-82c1-205cf7993439';
export function isAgentPrincipal(
  principal: Principal,
): principal is AgentPrincipal {
  return 'kind' in principal && principal.kind === 'jarvis-agent';
}
export function isRunnerPrincipal(
  principal: Principal,
): principal is RunnerPrincipal {
  return 'kind' in principal && principal.kind === 'jarvis-runner';
}
export function isPhoneEventGridPrincipal(
  principal: Principal,
): principal is PhoneEventGridPrincipal {
  return 'kind' in principal && principal.kind === 'jarvis-phone-event-grid';
}
export function isDeployPrincipal(
  principal: Principal,
): principal is DeployPrincipal {
  return 'kind' in principal && principal.kind === 'jarvis-deploy';
}
export class AuthenticationDenied extends Error {
  constructor(public readonly statusCode: 401 | 403) { super('Authentication denied'); }
}
export function isHealthConnectorPrincipal(principal: Principal): principal is HealthConnectorPrincipal {
  return 'kind' in principal && principal.kind === 'jarvis-daily-connector';
}

export function createTokenVerifier(config: AuthConfig, keys?: JWTVerifyGetKey): TokenVerifier {
  const connectorClientId = config.healthConnectorClientId?.toLowerCase();
  if (config.healthConnectorClientId !== undefined &&
      (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(config.healthConnectorClientId) ||
       [config.apiClientId, retiredPcBridgeClientId].some(id => id.toLowerCase() === config.healthConnectorClientId?.toLowerCase()))) {
    throw new ConfigurationError('The Health connector must identify a separate approved OAuth client');
  }
  const issuer = `https://login.microsoftonline.com/${config.tenantId}/v2.0`;
  const v1Issuer = `https://sts.windows.net/${config.tenantId}/`;
  const jwks = keys ?? createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${config.tenantId}/discovery/v2.0/keys`), {
    timeoutDuration: 5000,
    cooldownDuration: 30_000,
    cacheMaxAge: 600_000,
  });
  return async (token) => {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, jwks, {
        algorithms: ['RS256'], issuer: [issuer, v1Issuer], audience: [config.apiClientId, azureManagementAudience],
        requiredClaims: ['exp', 'nbf', 'iat', 'tid', 'ver', 'oid'],
        clockTolerance: 5,
      }));
    } catch { throw new AuthenticationDenied(401); }
    const managementToken = payload.aud === azureManagementAudience;
    const validVersion = managementToken
      ? (payload.iss === issuer && payload.ver === '2.0') || (payload.iss === v1Issuer && payload.ver === '1.0')
      : payload.iss === issuer && payload.ver === '2.0';
    if (!validVersion || payload.tid !== config.tenantId || typeof payload.oid !== 'string' ||
      !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(payload.oid)) {
      throw new AuthenticationDenied(401);
    }
    // v2.0 tokens name the client in `azp`; `appid` is the v1.0 spelling and is checked as well.
    if ([payload.azp, payload.appid].some(client => typeof client === 'string' && client.toLowerCase() === retiredPcBridgeClientId)) {
      throw new AuthenticationDenied(403);
    }
    const objectId = payload.oid.toLowerCase();
    if (managementToken) {
      if (objectId !== config.deployObjectId || payload.scp !== undefined ||
          (payload.idtyp !== undefined && payload.idtyp !== 'app')) {
        throw new AuthenticationDenied(403);
      }
      return { kind: 'jarvis-deploy', objectId, tenantId: config.tenantId };
    }
    if (payload.aud !== config.apiClientId || payload.iss !== issuer || payload.ver !== '2.0') {
      throw new AuthenticationDenied(401);
    }
    const scopes = typeof payload.scp === 'string' ? payload.scp.split(' ') : [];
    if (connectorClientId !== undefined && typeof payload.azp === 'string' && payload.azp.toLowerCase() === connectorClientId) {
      if (objectId !== config.ownerObjectId || !scopes.length || payload.roles !== undefined ||
          (payload.idtyp !== undefined && payload.idtyp !== 'user') ||
          scopes.some(scope => scope !== healthNutritionScopes.read && scope !== healthNutritionScopes.write)) {
        throw new AuthenticationDenied(403);
      }
      return {
        kind: 'jarvis-daily-connector', objectId, tenantId: config.tenantId, clientId: connectorClientId,
        scopes: scopes.filter(scope => scope === healthNutritionScopes.read || scope === healthNutritionScopes.write),
      };
    }
    if (scopes.includes(healthNutritionScopes.read) || scopes.includes(healthNutritionScopes.write)) {
      throw new AuthenticationDenied(403);
    }
    if (Array.isArray(payload.roles) && payload.roles.includes(runnerEventsRole)) {
      if (payload.scp !== undefined || (payload.idtyp !== undefined && payload.idtyp !== 'app')) {
        throw new AuthenticationDenied(403);
      }
      return { kind: 'jarvis-runner', objectId, tenantId: config.tenantId };
    }
    if (config.phoneEventGridObjectId !== undefined && objectId === config.phoneEventGridObjectId) {
      if (payload.scp !== undefined || (payload.idtyp !== undefined && payload.idtyp !== 'app')) {
        throw new AuthenticationDenied(403);
      }
      return { kind: 'jarvis-phone-event-grid', objectId, tenantId: config.tenantId };
    }
    if (config.agentObjectId !== undefined && objectId === config.agentObjectId) {
      // The agent identity signs in app-only: an assigned application role and no delegated scope.
      if (payload.scp !== undefined || !Array.isArray(payload.roles) || !payload.roles.includes(agentToolsRole) ||
        (payload.idtyp !== undefined && payload.idtyp !== 'app')) {
        throw new AuthenticationDenied(403);
      }
      return { kind: 'jarvis-agent', objectId, tenantId: config.tenantId };
    }
    // ID tokens and app-only tokens have no delegated API scope and cannot pass.
    if (objectId !== config.ownerObjectId || typeof payload.scp !== 'string' ||
      !payload.scp.split(' ').includes('access_as_user')) {
      throw new AuthenticationDenied(403);
    }
    const displayName = payload.name;
    return {
      objectId,
      tenantId: config.tenantId,
      displayName: typeof displayName === 'string' && displayName.trim().length > 0 &&
        displayName.length <= 200 && !Array.from(displayName).some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        })
        ? displayName.trim()
        : 'Dan',
    };
  };
}
