/**
 * Where the access token of an org connected by URL comes from.
 *
 * A token written into the config travels with it - configs are shared and
 * committed for their matchers and solvers - so it can also be kept out of the
 * config: in a file of its own (`sourceOrgTokenFile` / `targetOrgTokenFile`),
 * or in an environment variable (MIGR_TS_SOURCE_ORG_TOKEN /
 * MIGR_TS_TARGET_ORG_TOKEN), which works the same on Windows, Linux and macOS
 * and is how CI systems hand out secrets. There is deliberately no command-line
 * flag: arguments show up in process listings and shell history.
 *
 * What the config names wins over the environment: the token or the token file
 * (naming both is refused), and only when it names neither is the variable read.
 * None of this is consulted for an org connected by alias.
 */
import fs from 'fs';
import { Options } from './config';

export type OrgSide = 'source' | 'target';

export const ORG_TOKEN_ENV: Record<OrgSide, string> = {
    source: 'MIGR_TS_SOURCE_ORG_TOKEN',
    target: 'MIGR_TS_TARGET_ORG_TOKEN',
};

function configured(options: Options, side: OrgSide) {
    return side === 'source'
        ? { alias: options.sourceOrg, token: options.sourceOrgToken, tokenFile: options.sourceOrgTokenFile, tokenKey: 'sourceOrgToken', fileKey: 'sourceOrgTokenFile' }
        : { alias: options.targetOrg, token: options.targetOrgToken, tokenFile: options.targetOrgTokenFile, tokenKey: 'targetOrgToken', fileKey: 'targetOrgTokenFile' };
}

/**
 * Refuses a token given two ways, or a token file that is not there - from the
 * runner's constructor, so a mistyped path fails before anything is fetched.
 * Only the sides that connect to an org are checked.
 */
export function validateOrgTokenOptions(options: Options, isMigrateFromFile: boolean, isMigrateToFile: boolean): void {
    const sides: OrgSide[] = [];
    if (!isMigrateFromFile) sides.push('source');
    if (!isMigrateToFile) sides.push('target');
    for (const side of sides) {
        const { token, tokenFile, tokenKey, fileKey } = configured(options, side);
        if (tokenFile === undefined) {
            continue;
        }
        if (token !== undefined) {
            throw new Error(`Specify either ${tokenKey} or ${fileKey}, not both`);
        }
        if (!fs.existsSync(tokenFile)) {
            throw new Error(`${fileKey} not found: ${tokenFile}`);
        }
    }
}

/**
 * The access token to connect `side` with, or undefined when there is none (or
 * the org is connected by alias, which needs none). A token file holds the token
 * alone; surrounding whitespace, the trailing newline an editor adds and the BOM
 * Windows editors add are dropped. An empty file or variable is an error rather
 * than no token, since it is almost certainly a mistake.
 */
export function resolveOrgToken(options: Options, side: OrgSide, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const { alias, token, tokenFile, fileKey } = configured(options, side);
    if (alias) {
        return undefined;
    }
    if (token !== undefined) {
        return token;
    }
    if (tokenFile !== undefined) {
        let text: string;
        try {
            text = fs.readFileSync(tokenFile, 'utf8');
        } catch (error) {
            throw new Error(`Cannot read ${fileKey} ${tokenFile}: ${error instanceof Error ? error.message : String(error)}`);
        }
        const fromFile = text.replace(/^\uFEFF/, '').trim();
        if (!fromFile) {
            throw new Error(`${fileKey} ${tokenFile} is empty`);
        }
        return fromFile;
    }
    const variable = ORG_TOKEN_ENV[side];
    const fromEnv = env[variable];
    if (fromEnv === undefined) {
        return undefined;
    }
    if (!fromEnv.trim()) {
        throw new Error(`${variable} is set but empty`);
    }
    return fromEnv.trim();
}
