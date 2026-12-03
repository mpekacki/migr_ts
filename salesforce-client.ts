import { Connection, AuthInfo } from '@salesforce/core';
import { DescribeSObjectResult, DescribeGlobalResult } from 'jsforce';
import type { QueryOptions } from 'jsforce/lib/query';

export interface AuthConfig {
    orgAlias?: string;
    orgUrl?: string;
    orgToken?: string;
}

export interface SaveError {
    message: string;
    fields: string[];
}

export interface SaveResult {
    id: string;
    success: boolean;
    errors: SaveError[];
}

/**
 * The outcome of an Anonymous Apex execution, as the Tooling API reports it.
 * Declared here rather than imported from jsforce so the fakes in the test suite
 * can produce one without reaching into its internals, the way SaveResult works.
 *
 * A script that does not compile comes back with `compiled: false` and a
 * `compileProblem`; one that throws comes back compiled but with `success: false`
 * and an `exceptionMessage`.
 */
export interface ApexExecutionResult {
    compiled: boolean;
    compileProblem: string | null;
    success: boolean;
    line: number;
    column: number;
    exceptionMessage: string | null;
    exceptionStackTrace: string | null;
}

export interface SalesforceClient {
    describeGlobal(): Promise<DescribeGlobalResult>;
    describeSObject(sObjectName: string): Promise<DescribeSObjectResult>;
    retrieve(sObjectName: string, recordId: string): Promise<any>;
    retrieveMany(sObjectName: string, recordIds: string[], fields: string[]): Promise<(any | null)[]>;
    retrieveBlob(sObjectName: string, recordId: string, fieldName: string): Promise<string>;
    find(sObjectName: string, conditions: Record<string, string>): any;
    select(sObjectName: string): any;
    query(soql: string): Promise<any>;
    queryMore(nextRecordsUrl: string): Promise<any[]>;
    bulkCreate(records: any[]): Promise<SaveResult[]>;
    bulkUpdate(records: any[]): Promise<SaveResult[]>;
    update(sObjectName: string, record: any): Promise<void>;
    executeAnonymous(apexCode: string): Promise<ApexExecutionResult>;
    getVersion(): string;
}

export class DefaultSalesforceClient implements SalesforceClient {
    constructor(private connection: Connection) {}

    static async createFromAuth(authConfig: AuthConfig): Promise<DefaultSalesforceClient> {
        const allAuths = await AuthInfo.listAllAuthorizations();
        
        let authInfo: AuthInfo;
        if (authConfig.orgAlias) {
            const getOrgUsername = (alias: string) => allAuths.find(auth => auth.aliases?.includes(alias))?.username;
            const username = getOrgUsername(authConfig.orgAlias);
            if (!username) {
                throw new Error(`Unable to find username for org alias: ${authConfig.orgAlias}`);
            }
            authInfo = await AuthInfo.create({ username });
        } else if (authConfig.orgUrl && authConfig.orgToken) {
            authInfo = await AuthInfo.create({
                username: authConfig.orgToken,
                accessTokenOptions: {
                    instanceUrl: authConfig.orgUrl,
                    serverUrl: authConfig.orgUrl,
                    sessionId: authConfig.orgToken
                }
            });
        } else {
            throw new Error('Org authentication missing: provide either an org alias, or an org URL with an access token (in the config, in a token file, or in MIGR_TS_SOURCE_ORG_TOKEN / MIGR_TS_TARGET_ORG_TOKEN)');
        }
        
        const connection = await Connection.create({ authInfo });
        return new DefaultSalesforceClient(connection);
    }

    async describeGlobal(): Promise<DescribeGlobalResult> {
        return await this.connection.describeGlobal();
    }

    async describeSObject(sObjectName: string): Promise<DescribeSObjectResult> {
        return await this.connection.sobject(sObjectName).describe();
    }

    async retrieve(sObjectName: string, recordId: string): Promise<any> {
        return await this.connection.sobject(sObjectName).retrieve(recordId);
    }

    /**
     * Several records of one SObject in a single request (sObject Collections,
     * up to 2000 ids). The answer has one entry per id, in the order asked, with
     * null for an id that is not there or not visible. Unlike a single retrieve
     * the fields have to be named; a field the org does not have, or the user
     * cannot read, fails the whole request. POST rather than GET because the ids
     * go in the body: a GET runs out of URL long before 2000 of them.
     */
    async retrieveMany(sObjectName: string, recordIds: string[], fields: string[]): Promise<(any | null)[]> {
        return (await this.connection.request({
            method: 'POST',
            url: `/services/data/v${this.connection.version}/composite/sobjects/${sObjectName}`,
            body: JSON.stringify({ ids: recordIds, fields })
        })) as (any | null)[];
    }

    /**
     * The contents of a blob (base64) field, base64 encoded.
     *
     * Retrieving a record does not bring its files along: a blob field comes back
     * holding the path of the endpoint that serves it
     * ("/services/data/v67.0/sobjects/ContentVersion/068.../VersionData"), so the
     * bytes have to be asked for separately. jsforce's `encoding` option decides
     * how it decodes the response body, and base64 is exactly the form the field
     * takes on the way back into the target org, so no buffer is ever held in
     * two representations at once. `responseType` pins the body parser to plain
     * text - without it a file served as application/json would be JSON.parse'd
     * rather than handed over as it came.
     */
    async retrieveBlob(sObjectName: string, recordId: string, fieldName: string): Promise<string> {
        return (await this.connection.request(
            {
                method: 'GET',
                url: `/services/data/v${this.connection.version}/sobjects/${sObjectName}/${recordId}/${fieldName}`
            },
            { encoding: 'base64', responseType: 'text/plain' }
        )) as unknown as string;
    }

    find(sObjectName: string, conditions: Record<string, string>) {
        return this.connection.sobject(sObjectName).find(conditions);
    }

    select(sObjectName: string) {
        return this.connection.sobject(sObjectName).select('Id');
    }

    /**
     * Every row the query returns. A plain query stops at the first batch (2000
     * rows at most) and leaves the rest behind a nextRecordsUrl; autoFetch follows
     * it to the end, and maxFetch lifts jsforce's own 10,000 row cap.
     */
    async query(soql: string): Promise<any> {
        return await this.connection.query(soql, { autoFetch: true, maxFetch: Number.MAX_SAFE_INTEGER });
    }

    /**
     * Every record left behind a nextRecordsUrl - in particular the one a
     * subquery result carries when a parent has more children than fit its first
     * page, which no autoFetch of the parent query follows.
     */
    async queryMore(nextRecordsUrl: string): Promise<any[]> {
        // queryMore is typed to want every option, though like query it fills in the rest
        const options: Partial<QueryOptions> = { autoFetch: true, maxFetch: Number.MAX_SAFE_INTEGER };
        return (await this.connection.queryMore(nextRecordsUrl, options as QueryOptions)).records;
    }

    async bulkCreate(records: any[]): Promise<SaveResult[]> {
        return (await this.connection.request({
            method: 'POST',
            url: `/services/data/v${this.connection.version}/composite/sobjects`,
            body: JSON.stringify({
                allOrNone: false,
                records: records
            })
        })) as SaveResult[];
    }

    async bulkUpdate(records: any[]): Promise<SaveResult[]> {
        return (await this.connection.request({
            method: 'PATCH',
            url: `/services/data/v${this.connection.version}/composite/sobjects`,
            body: JSON.stringify({
                allOrNone: false,
                records: records
            })
        })) as SaveResult[];
    }

    async update(sObjectName: string, record: any): Promise<void> {
        await this.connection.sobject(sObjectName).update(record);
    }

    /** Anonymous Apex goes through the Tooling API, not the REST data endpoints. */
    async executeAnonymous(apexCode: string): Promise<ApexExecutionResult> {
        return await this.connection.tooling.executeAnonymous(apexCode);
    }

    getVersion(): string {
        return this.connection.version;
    }
}