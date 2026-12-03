import fs from 'fs';
import os from 'os';
import path from 'path';
import { Options } from '../config';
import { ORG_TOKEN_ENV, resolveOrgToken, validateOrgTokenOptions } from '../org-auth';

const base = { targetOrg: undefined as unknown as string, relatedRecordDepthLimit: 1 } as Options;

describe('org token resolution', () => {
    let dir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migr-ts-token-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function tokenFile(contents: string): string {
        const file = path.join(dir, 'token.txt');
        fs.writeFileSync(file, contents);
        return file;
    }

    it('uses the token in the config', () => {
        expect(resolveOrgToken({ ...base, sourceOrgToken: 'abc' }, 'source', {})).toBe('abc');
    });

    it('reads the token file, dropping whitespace, line ending and BOM', () => {
        const file = tokenFile('\uFEFF  00Dxx!token  \r\n');
        expect(resolveOrgToken({ ...base, targetOrgTokenFile: file }, 'target', {})).toBe('00Dxx!token');
    });

    it('falls back to the environment variable of its side', () => {
        const env = { [ORG_TOKEN_ENV.source]: 'from-source-env', [ORG_TOKEN_ENV.target]: ' from-target-env\n' };
        expect(resolveOrgToken(base, 'source', env)).toBe('from-source-env');
        expect(resolveOrgToken(base, 'target', env)).toBe('from-target-env');
    });

    it('prefers what the config names over the environment', () => {
        const env = { [ORG_TOKEN_ENV.source]: 'from-env' };
        expect(resolveOrgToken({ ...base, sourceOrgToken: 'inline' }, 'source', env)).toBe('inline');
        expect(resolveOrgToken({ ...base, sourceOrgTokenFile: tokenFile('in-file') }, 'source', env)).toBe('in-file');
    });

    it('needs no token for an org connected by alias', () => {
        const env = { [ORG_TOKEN_ENV.source]: 'from-env' };
        expect(resolveOrgToken({ ...base, sourceOrg: 'src', sourceOrgToken: 'inline' }, 'source', env)).toBeUndefined();
    });

    it('returns undefined when no token is given anywhere', () => {
        expect(resolveOrgToken(base, 'source', {})).toBeUndefined();
    });

    it('refuses an empty token file or variable', () => {
        expect(() => resolveOrgToken({ ...base, sourceOrgTokenFile: tokenFile(' \n') }, 'source', {})).toThrow(/sourceOrgTokenFile .* is empty/);
        expect(() => resolveOrgToken(base, 'target', { [ORG_TOKEN_ENV.target]: '  ' })).toThrow(`${ORG_TOKEN_ENV.target} is set but empty`);
    });

    it('reports a token file it cannot read without its contents', () => {
        const missing = path.join(dir, 'missing.txt');
        expect(() => resolveOrgToken({ ...base, sourceOrgTokenFile: missing }, 'source', {})).toThrow(/Cannot read sourceOrgTokenFile/);
    });
});

describe('org token validation', () => {
    it('refuses a token and a token file for the same org', () => {
        const options = { ...base, targetOrgToken: 'abc', targetOrgTokenFile: __filename };
        expect(() => validateOrgTokenOptions(options, false, false)).toThrow('Specify either targetOrgToken or targetOrgTokenFile, not both');
    });

    it('refuses a token file that is not there', () => {
        const options = { ...base, sourceOrgTokenFile: './no-such-token-file' };
        expect(() => validateOrgTokenOptions(options, false, false)).toThrow('sourceOrgTokenFile not found: ./no-such-token-file');
    });

    it('ignores the side that is a file rather than an org', () => {
        const options = { ...base, sourceOrgTokenFile: './no-such-token-file', targetOrgTokenFile: './no-such-token-file' };
        expect(() => validateOrgTokenOptions(options, true, true)).not.toThrow();
    });
});
