import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { requireEnv } from '../shared/config';
import { getSecretsClient } from './clients';

let plateKey: Promise<string> | undefined;

/**
 * The key that turns license plates into vehicle IDs (src/domain/plates.ts). Fetched once per Lambda
 * environment, and only when a plate read arrives, so other events never depend on Secrets Manager.
 * A failed fetch isn't cached: the next request tries again.
 */
export function plateHashKey(): Promise<string> {
  plateKey ??= getSecretsClient()
    .send(new GetSecretValueCommand({ SecretId: requireEnv('PLATE_HASH_KEY_SECRET') }))
    .then(({ SecretString }) => {
      if (!SecretString) throw new Error('The plate hash key secret is empty');
      return SecretString;
    })
    .catch((error: unknown) => {
      plateKey = undefined;
      throw error;
    });
  return plateKey;
}

/** Tests only: forget the cached key. */
export function resetPlateHashKey(): void {
  plateKey = undefined;
}
