/**
 * The e2e scenarios, defined once and executed in two contexts:
 * e2e.test.ts runs them against real scratch orgs and the built CLI,
 * e2e-mock.test.ts runs them against in-memory orgs and an in-process `main()`.
 *
 * A scenario may only talk to its orgs through the `TestOrg` interface and may
 * only start migrations through `ctx.runMigration`, so anything it asserts holds
 * in both contexts. Anything that is true of only one of them belongs in that
 * context's test file, not here.
 */

import { expect } from '@jest/globals';
import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import { edgeLabel, PathStep, RetrievedRecord, tracePath } from '../record-paths';
import {
    CONTRACT_STATUS_ERROR,
    E2EContext,
    E2EScenario,
    FUSSY_FIELD_ERROR,
    TestOrg,
    assertFixedErrors,
    assertRecordMappedTo,
    assertRecordMigrated,
    assertRecordNotMigrated,
    assertRecordSkipped,
    attachFile,
    confirmMigration,
    createAccount,
    createActivatedContract,
    createBasicConfig,
    createContract,
    createDuplicateCustObjCs,
    createFile,
    createFussyCustObjD,
    createRecord,
    createTokenAuthConfig,
    writeTokenFile,
    withEnv,
    defaultMatchers,
    extractFussyColumnSolver,
    fixAlwaysFailsSolver,
    fixContractStatusSolver,
    hasSavedRecord,
    insertAccount,
    readFile,
    readLogEvents,
    retrieveRecord,
    scenario,
    UNCOMPILABLE_APEX,
    writeApexScript
} from './e2e-harness';

// Reads a table out of a migr_ts SQLite export so the export can be inspected
// with plain SQL, which is the point of exporting to SQLite instead of JSON.
function queryExportedRecords(dbPath: string, sObjectType: string): any[] {
    const db = new DatabaseSync(dbPath);
    try {
        return db.prepare(`SELECT * FROM "${sObjectType}" ORDER BY rowid`).all() as any[];
    } finally {
        db.close();
    }
}

// Creates an account hierarchy where the parent account's contract triggers an
// unhandled insert error (activated contract) and the child account's contract inserts cleanly
async function createFullAutoTestRecords(sourceOrg: TestOrg) {
    const account = await createAccount(sourceOrg, 'Cloud Kicks');
    const childAccount = await createRecord(sourceOrg, 'Account', {
        Name: 'Child Account',
        ParentId: account.id
    });
    const contract = await createActivatedContract(sourceOrg, account.id);
    const contract2 = await createContract(sourceOrg, childAccount.id);
    return { account, contract, contract2 };
}

// A Custom_Object_C__c holding `ref` in External_Id__c, and Accounts naming it by
// that value in Related_Ref__c - plus one naming something else. C leads to A and
// B (C -> A -> B -> C) because those have required lookups in the live orgs.
/**
 * Custom_Object_C__c records in the source, each with a twin in the target
 * holding the same External_Id__c - so every one of them fails to insert as a
 * duplicate, all in the same batch. Returns the source ids.
 */
async function createDuplicatedCustomObjects(ctx: E2EContext, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
        const externalId = `ext-${Math.random()}`;
        const record = await createRecord(ctx.sourceOrg, 'Custom_Object_C__c', { External_Id__c: externalId });
        await createRecord(ctx.targetOrg, 'Custom_Object_C__c', { External_Id__c: externalId });
        ids.push(record.id);
    }
    return ids;
}

async function createValueLookupChildren(sourceOrg: TestOrg) {
    // External_Id__c holds at most 32 characters.
    const ref = `vl-${Math.random().toString(36).slice(2, 14)}`;
    const custObjC = await createRecord(sourceOrg, 'Custom_Object_C__c', { External_Id__c: ref });
    const custObjB = await createRecord(sourceOrg, 'Custom_Object_B__c', { Lookup_to_C__c: custObjC.id });
    const custObjA = await createRecord(sourceOrg, 'Custom_Object_A__c', { Lookup_to_B__c: custObjB.id });
    await sourceOrg.update('Custom_Object_C__c', { Id: custObjC.id, Lookup_to_A__c: custObjA.id });
    const naming1 = await createRecord(sourceOrg, 'Account', { Name: 'Naming 1', Related_Ref__c: ref });
    const naming2 = await createRecord(sourceOrg, 'Account', { Name: 'Naming 2', Related_Ref__c: ref });
    const unrelated = await createRecord(sourceOrg, 'Account', { Name: 'Unrelated', Related_Ref__c: `${ref}-other` });
    return { ref, custObjC, naming1, naming2, unrelated };
}

const VALUE_LOOKUP_WITH_CHILDREN = {
    Account: [{ field: 'Related_Ref__c', sObjectType: 'Custom_Object_C__c', matchField: 'External_Id__c', includeChildren: true }]
};

export const e2eScenarios: E2EScenario[] = [

    scenario('migrate record - single', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');

        const config = createBasicConfig(ctx, [account.id]);
        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, account.id);
    }),

    scenario('migrate records - from a SOQL query', async (ctx: E2EContext) => {
        // Related_Ref__c rather than Name, so the two records the query finds do
        // not have to share a name.
        const ref = `rq-${Math.random().toString(36).slice(2, 14)}`;
        const account1 = await createRecord(ctx.sourceOrg, 'Account', { Name: 'Queried 1', Related_Ref__c: ref });
        const account2 = await createRecord(ctx.sourceOrg, 'Account', { Name: 'Queried 2', Related_Ref__c: ref });
        const unrelated = await createRecord(ctx.sourceOrg, 'Account', { Name: 'Not queried', Related_Ref__c: `${ref}-other` });

        // account1 is in recordIds as well: the run starts from it once.
        const config = createBasicConfig(ctx, [account1.id], {
            recordQueries: [`SELECT Id FROM Account WHERE Related_Ref__c = '${ref}'`]
        });
        const { parsedOutput, capturedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, account1.id);
        assertRecordMigrated(parsedOutput, account2.id);
        assertRecordNotMigrated(parsedOutput, unrelated.id);
        expect(Object.keys(parsedOutput.requestedRecords).sort()).toEqual([account1.id, account2.id].sort());
        const queried = capturedOutput.filter(event => event.type === 'queried_records');
        expect(queried.map(event => event.data.count)).toEqual([2]);
        // Starting records, so neither came through another record.
        const retrieved: RetrievedRecord[] = capturedOutput.find(event => event.type === 'retrieved_records')!.data.records;
        for (const id of [account1.id, account2.id]) {
            expect(retrieved.find(record => record.id === id)?.origin).toBeUndefined();
        }
    }),

    scenario('url and token auth', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');

        const config = createTokenAuthConfig(ctx, [account.id]);
        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, account.id);
    }),

    scenario('url and token auth, tokens in files', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');

        const config = {
            sourceOrgUrl: ctx.sourceOrg.instanceUrl,
            sourceOrgTokenFile: writeTokenFile('source', ctx.sourceOrg.accessToken),
            targetOrgUrl: ctx.targetOrg.instanceUrl,
            targetOrgTokenFile: writeTokenFile('target', ctx.targetOrg.accessToken),
            recordIds: [account.id],
            matchers: defaultMatchers
        };
        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, account.id);
    }),

    scenario('url and token auth, tokens in environment variables', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');

        const config = {
            sourceOrgUrl: ctx.sourceOrg.instanceUrl,
            targetOrgUrl: ctx.targetOrg.instanceUrl,
            recordIds: [account.id],
            matchers: defaultMatchers
        };
        const { parsedOutput } = await withEnv({
            MIGR_TS_SOURCE_ORG_TOKEN: ctx.sourceOrg.accessToken,
            MIGR_TS_TARGET_ORG_TOKEN: ctx.targetOrg.accessToken
        }, () => ctx.runMigration(config));

        assertRecordMigrated(parsedOutput, account.id);
    }),

    scenario('source auth token, target auth alias', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');

        const config = {
            sourceOrgUrl: ctx.sourceOrg.instanceUrl,
            sourceOrgToken: ctx.sourceOrg.accessToken,
            targetOrg: ctx.targetOrg.alias,
            recordIds: [account.id],
            matchers: defaultMatchers
        };

        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, account.id);
    }),

    scenario('source auth alias, target auth token', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');

        const config = {
            sourceOrg: ctx.sourceOrg.alias,
            targetOrgUrl: ctx.targetOrg.instanceUrl,
            targetOrgToken: ctx.targetOrg.accessToken,
            recordIds: [account.id],
            matchers: defaultMatchers
        };

        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, account.id);
    }),

    scenario('migrate record - complex', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contact = await createRecord(ctx.sourceOrg, 'Contact', { FirstName: 'Spider', LastName: 'Jerusalem', AccountId: account.id });

        const campaignFields = { Name: `Aaa! ${Math.random()}`, IsActive: true };
        const campaignOrgA = await createRecord(ctx.sourceOrg, 'Campaign', campaignFields);
        const campaignOrgB = await createRecord(ctx.targetOrg, 'Campaign', campaignFields);

        const opportunity = await createRecord(ctx.sourceOrg, 'Opportunity', {
            Name: 'Blasto Bandage',
            CampaignId: campaignOrgA.id,
            AccountId: account.id,
            StageName: 'Prospecting',
            CloseDate: new Date().toISOString()
        });

        const user = await ctx.sourceOrg.findIds('User', { Name: 'Integration User' });
        expect(user.length).toBeGreaterThan(0);
        expect(user[0].Id).toBeDefined();

        const custObjC = await createRecord(ctx.sourceOrg, 'Custom_Object_C__c', { OwnerId: user[0].Id });
        const custObjB = await createRecord(ctx.sourceOrg, 'Custom_Object_B__c', { Lookup_to_C__c: custObjC.id });
        const custObjA = await createRecord(ctx.sourceOrg, 'Custom_Object_A__c', { Lookup_to_B__c: custObjB.id });

        // create circular dependency
        await ctx.sourceOrg.update('Custom_Object_C__c', { Id: custObjC.id, Lookup_to_A__c: custObjA.id });

        const config = createBasicConfig(ctx, [opportunity.id, custObjB.id, custObjA.id], {
            matchers: [...defaultMatchers, {
                sObjectType: 'Campaign',
                fieldMappings: [
                    { sourceField: 'Name', targetField: 'Name' },
                    { sourceField: 'IsActive', targetField: 'IsActive' }
                ]
            }],
            relationships: {
                "Account": [
                    {
                        "name": "Contacts"
                    }
                ]
            }
        });

        const { parsedOutput } = await ctx.runMigration(config, confirmMigration((recordCounts) => {
            // event data should contain record counts by sobject type
            const expectedCounts: any = {
                Account: 1,
                Contact: 1,
                Opportunity: 1,
                Custom_Object_A__c: 1,
                Custom_Object_B__c: 1,
                Custom_Object_C__c: 1
            };
            for (const [sObjectType, count] of Object.entries(expectedCounts)) {
                expect(recordCounts).toHaveProperty(sObjectType);
                expect(recordCounts[sObjectType]).toBe(count);
            }
        }));

        const newOpportunityId = assertRecordMigrated(parsedOutput, opportunity.id);
        const newAccountId = assertRecordMigrated(parsedOutput, account.id);
        const newContactId = assertRecordMigrated(parsedOutput, contact.id);

        // should be able to query the new opportunity record
        const newOpportunity = await retrieveRecord(ctx.targetOrg, 'Opportunity', newOpportunityId);
        expect(newOpportunity.Name).toEqual('Blasto Bandage');
        expect(newOpportunity.CampaignId).toEqual(campaignOrgB.id);

        // should be able to query the new account record
        const newAccount = await retrieveRecord(ctx.targetOrg, 'Account', newAccountId);
        expect(newAccount.Name).toEqual('Cloud Kicks');

        // should be able to query the new contact record
        const newContact = await retrieveRecord(ctx.targetOrg, 'Contact', newContactId);
        expect(newContact.FirstName).toEqual('Spider');
        expect(newContact.LastName).toEqual('Jerusalem');

        // Check if the new opportunity is associated with the new account
        expect(newOpportunity.AccountId).toEqual(newAccountId);

        const newCustObjAId = assertRecordMigrated(parsedOutput, custObjA.id);
        const newCustObjBId = assertRecordMigrated(parsedOutput, custObjB.id);
        const newCustObjCId = assertRecordMigrated(parsedOutput, custObjC.id);

        // should be able to query the new custom object C record, and its owner
        // should be the target org's own Integration User
        const newCustObjC = await retrieveRecord(ctx.targetOrg, 'Custom_Object_C__c', newCustObjCId);
        expect(newCustObjC.Lookup_to_A__c).toEqual(newCustObjAId);
        const newOwner = await retrieveRecord(ctx.targetOrg, 'User', newCustObjC.OwnerId);
        expect(newOwner.Name).toEqual('Integration User');

        // should be able to query the new custom object A record
        const newCustObjA = await retrieveRecord(ctx.targetOrg, 'Custom_Object_A__c', newCustObjAId);
        expect(newCustObjA.Lookup_to_B__c).toEqual(newCustObjBId);

        // should be able to query the new custom object B record
        const newCustObjB = await retrieveRecord(ctx.targetOrg, 'Custom_Object_B__c', newCustObjBId);
        expect(newCustObjB.Lookup_to_C__c).toEqual(newCustObjCId);

        // given
        const contact2 = await createRecord(ctx.sourceOrg, 'Contact', { FirstName: 'Ocean', LastName: 'Man', AccountId: account.id });

        config.recordIds = [contact2.id, custObjA.id];

        const { parsedOutput: parsedOutput2, capturedOutput } = await ctx.runMigration(config);
        // should only create new records, nothing to update afterwards
        expect(capturedOutput.filter(event => event.type === 'updating_record')).toHaveLength(0);

        const newContactId2 = assertRecordMigrated(parsedOutput2, contact2.id);

        // should be able to query the new contact record
        const newContact2 = await retrieveRecord(ctx.targetOrg, 'Contact', newContactId2);
        expect(newContact2.FirstName).toEqual('Ocean');
        expect(newContact2.LastName).toEqual('Man');
        expect(newContact2.AccountId).toEqual(newAccountId);
    }),

    scenario('match record by id field', async (ctx: E2EContext) => {
        const { sourceRecord: custObjC, targetRecord: custObjC2 } = await createDuplicateCustObjCs(ctx.sourceOrg, ctx.targetOrg);

        const custObjB = await createRecord(ctx.sourceOrg, 'Custom_Object_B__c', { Lookup_to_C__c: custObjC.id });
        const custObjB2 = await createRecord(ctx.targetOrg, 'Custom_Object_B__c', { Lookup_to_C__c: custObjC2.id });

        const config = createBasicConfig(ctx, [custObjB.id], {
            matchers: [
                ...defaultMatchers,
                {
                    sObjectType: 'Custom_Object_B__c',
                    fieldMappings: [
                        { sourceField: 'Lookup_to_C__c', targetField: 'Lookup_to_C__c' }
                    ]
                },
                {
                    sObjectType: 'Custom_Object_C__c',
                    fieldMappings: [
                        { sourceField: 'External_Id__c', targetField: 'External_Id__c' }
                    ]
                }
            ]
        });

        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordMappedTo(parsedOutput, custObjB.id, custObjB2.id);
    }),

    scenario('record is skipped, any field updates are cancelled', async (ctx: E2EContext) => {
        const { sourceRecord: custObjC } = await createDuplicateCustObjCs(ctx.sourceOrg, ctx.targetOrg);

        const custObjB = await createRecord(ctx.sourceOrg, 'Custom_Object_B__c', { Lookup_to_C__c: custObjC.id });
        const custObjA = await createRecord(ctx.sourceOrg, 'Custom_Object_A__c', { Lookup_to_B__c: custObjB.id });

        await ctx.sourceOrg.update('Custom_Object_C__c', { Id: custObjC.id, Lookup_to_A__c: custObjA.id });

        const config = createBasicConfig(ctx, [custObjB.id]);

        await ctx.runMigration(config, (ioEvent, sendInput) => {
            if (ioEvent.type === 'confirm_migration') {
                sendInput('y');
            } else if (ioEvent.type === 'insert_error') {
                sendInput('s');
            }
        });

        // does not throw error
    }),

    scenario('migrate record with error - fixed automatically', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id], {
            solvers: [fixContractStatusSolver]
        });

        const { parsedOutput } = await ctx.runMigration(config);

        const newContractId = assertRecordMigrated(parsedOutput, contract.id);

        // should be able to query the new contract record
        const newContract = await retrieveRecord(ctx.targetOrg, 'Contract', newContractId);
        expect(newContract.Status).toEqual('Activated');

        // output should contain the error message
        assertFixedErrors(parsedOutput, contract.id, [
            { action: 'fix', changeFields: [{ field: 'Status', value: 'Draft' }] }
        ]);
    }),

    scenario('migrate record with error - solver matching the message exactly', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id], {
            solvers: [
                // A prefix of the error, which as a pattern would match it and
                // skip the record - as an exact solver it is simply not the message.
                {
                    action: 'skip',
                    message: CONTRACT_STATUS_ERROR.split('.')[0],
                    exact: true
                },
                { ...fixContractStatusSolver, exact: true }
            ]
        });

        const { parsedOutput } = await ctx.runMigration(config);

        const newContractId = assertRecordMigrated(parsedOutput, contract.id);

        const newContract = await retrieveRecord(ctx.targetOrg, 'Contract', newContractId);
        expect(newContract.Status).toEqual('Activated');

        assertFixedErrors(parsedOutput, contract.id, [
            { action: 'fix', changeFields: [{ field: 'Status', value: 'Draft' }] }
        ]);
    }),

    scenario('hide error from output if solver says so', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id], {
            solvers: [{ ...fixContractStatusSolver, hideError: true }]
        });

        const { parsedOutput } = await ctx.runMigration(config);

        const newContractId = assertRecordMigrated(parsedOutput, contract.id);

        // should be able to query the new contract record
        const newContract = await retrieveRecord(ctx.targetOrg, 'Contract', newContractId);
        expect(newContract.Status).toEqual('Activated');

        // output should not contain any errors
        expect(parsedOutput).toHaveProperty('errors');
        expect(parsedOutput.errors).not.toHaveProperty(contract.id);
    }),

    scenario('migrate record with error - fixed automatically, solver does not work', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id], {
            solvers: [
                {
                    action: 'fix',
                    message: CONTRACT_STATUS_ERROR,
                    changeFields: [
                        {
                            field: 'ContractTerm',
                            value: 11
                        }
                    ]
                }
            ]
        });

        const { parsedOutput } = await ctx.runMigration(config, ['y', 'f', '{"Status": "Draft"}']);

        const newContractId = assertRecordMigrated(parsedOutput, contract.id);

        // should be able to query the new contract record
        const newContract = await retrieveRecord(ctx.targetOrg, 'Contract', newContractId);
        expect(newContract.Status).toEqual('Activated');

        // output should contain the error message for both the failed solver and the manual fix
        assertFixedErrors(parsedOutput, contract.id, [
            { action: 'fix', changeFields: [{ field: 'ContractTerm', value: 11 }] },
            { action: 'fix', changeFields: [{ field: 'Status', value: 'Draft' }] }
        ]);
    }),

    scenario('migrate record with error - fixed manually', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id]);

        const { parsedOutput } = await ctx.runMigration(config, ['y', 'f', '{"Status": "Draft"}']);

        const newContractId = assertRecordMigrated(parsedOutput, contract.id);

        // should be able to query the new contract record
        const newContract = await retrieveRecord(ctx.targetOrg, 'Contract', newContractId);
        expect(newContract.Status).toEqual('Activated');

        // output should contain the error message
        assertFixedErrors(parsedOutput, contract.id, [
            { action: 'fix', changeFields: [{ field: 'Status', value: 'Draft' }] }
        ]);
    }),

    scenario('migrate record with error - fixed manually, invalid response to solution choice', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id]);

        const { parsedOutput } = await ctx.runMigration(config, ['y', 'blocked', 'f', '{"Status": "Draft"}']);

        const newContractId = assertRecordMigrated(parsedOutput, contract.id);

        // should be able to query the new contract record
        const newContract = await retrieveRecord(ctx.targetOrg, 'Contract', newContractId);
        expect(newContract.Status).toEqual('Activated');

        // output should contain the error message
        assertFixedErrors(parsedOutput, contract.id, [
            { action: 'fix', changeFields: [{ field: 'Status', value: 'Draft' }] }
        ]);
    }),

    scenario('migrate record with error - fixed manually, invalid JSON', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id]);

        const { parsedOutput } = await ctx.runMigration(config, ['y', 'f', '{"Status": Draft"}', 'asdasfd', '{"Status": "Draft"}']);

        const newContractId = assertRecordMigrated(parsedOutput, contract.id);

        // should be able to query the new contract record
        const newContract = await retrieveRecord(ctx.targetOrg, 'Contract', newContractId);
        expect(newContract.Status).toEqual('Activated');

        // output should contain the error message
        assertFixedErrors(parsedOutput, contract.id, [
            { action: 'fix', changeFields: [{ field: 'Status', value: 'Draft' }] }
        ]);
    }),

    scenario('migrate record with error - fixed automatically, remove field if new value is null', async (ctx: E2EContext) => {
        const { custObj, name } = await createFussyCustObjD(ctx.sourceOrg);

        const config = createBasicConfig(ctx, [custObj.id], {
            solvers: [extractFussyColumnSolver(null)]
        });

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config);

        const newCustObjId = assertRecordMigrated(parsedOutput, custObj.id);

        const newCustObj = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjId);
        expect(newCustObj.Name).toEqual(name);

        const usingSolver = capturedOutput.find(e => e.type === 'using_solver');
        expect(usingSolver).toBeDefined();
        expect(usingSolver?.data?.solverMessage).toEqual(FUSSY_FIELD_ERROR);
        expect(usingSolver?.data?.error?.includes('Field \'Fussy_Field_1__c\'  can\'t be')).toBeTruthy();
        expect(capturedOutput.find(e => e.type === 'updating_record')).toBeUndefined();
    }),

    scenario('migrate record with error - fixed manually, remove field if new value is null', async (ctx: E2EContext) => {
        const { custObj, name } = await createFussyCustObjD(ctx.sourceOrg);

        const config = createBasicConfig(ctx, [custObj.id]);

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config, ['y', 'f', '{"Fussy_Field_1__c": null}']);

        const newCustObjId = assertRecordMigrated(parsedOutput, custObj.id);

        const newCustObj = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjId);
        expect(newCustObj.Name).toEqual(name);

        expect(capturedOutput.find(e => e.type === 'insert_error' && e.data?.recordId === custObj.id && e.data?.error?.includes('Field \'Fussy_Field_1__c\'  can\'t be'))).toBeDefined();
        expect(capturedOutput.find(e => e.type === 'updating_record')).toBeUndefined();
    }),

    scenario('migrate record with error - automatically extract column name to update', async (ctx: E2EContext) => {
        const { custObj, name } = await createFussyCustObjD(ctx.sourceOrg);

        const config = createBasicConfig(ctx, [custObj.id], {
            solvers: [extractFussyColumnSolver(null)]
        });

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config);

        const newCustObjId = assertRecordMigrated(parsedOutput, custObj.id);

        const newCustObj = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjId);
        expect(newCustObj.Name).toEqual(name);

        expect(capturedOutput.filter(e => e.type === 'updating_record')).toHaveLength(0);
    }),

    scenario('skip solver only if messages were the same', async (ctx: E2EContext) => {
        const { custObj, name } = await createFussyCustObjD(ctx.sourceOrg, { Fussy_Field_1__c: 'blocked', Fussy_Field_2__c: 'blocked' });

        const config = createBasicConfig(ctx, [custObj.id], {
            solvers: [extractFussyColumnSolver('asdf')]
        });

        const { parsedOutput } = await ctx.runMigration(config);

        const newCustObjId = assertRecordMigrated(parsedOutput, custObj.id);

        const newCustObj = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjId);
        expect(newCustObj.Name).toEqual(name);

        expect(parsedOutput).toHaveProperty('errors');
        expect(parsedOutput.errors).toHaveProperty(custObj.id);
        expect(parsedOutput.errors[custObj.id]).toHaveLength(2);
    }),

    scenario('migrate record with error - manually add new solver', async (ctx: E2EContext) => {
        const { custObj: custObj1, name: name1 } = await createFussyCustObjD(ctx.sourceOrg, { Fussy_Field_1__c: 'blocked', Fussy_Field_2__c: 'blocked' });
        const { custObj: custObj2, name: name2 } = await createFussyCustObjD(ctx.sourceOrg, { Fussy_Field_1__c: 'blocked', Fussy_Field_2__c: 'blocked' });

        const config = createBasicConfig(ctx, [custObj1.id, custObj2.id]);

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config, ['y', 'a', '{"action": "extract_column", "message": "Field \'(\\\\w+)\'  can\'t be", "replaceWith": "asdf"}']);

        const newCustObjId1 = assertRecordMigrated(parsedOutput, custObj1.id);
        const newCustObjId2 = assertRecordMigrated(parsedOutput, custObj2.id);

        const newCustObj1 = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjId1);
        expect(newCustObj1.Name).toEqual(name1);
        expect(newCustObj1.Fussy_Field_1__c).toEqual('blocked');
        expect(newCustObj1.Fussy_Field_2__c).toEqual('blocked');

        const newCustObj2 = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjId2);
        expect(newCustObj2.Name).toEqual(name2);
        expect(newCustObj2.Fussy_Field_1__c).toEqual('blocked');
        expect(newCustObj2.Fussy_Field_2__c).toEqual('blocked');

        expect(capturedOutput.find(e => e.type === 'using_solver' && e.data?.solverAction === 'extract_column' && e.data?.error?.includes('Field \'Fussy_Field_1__c\'  can\'t be'))).toBeDefined();
    }),

    scenario('migrate record with error - manually add new solver, invalid solver', async (ctx: E2EContext) => {
        const { custObj: custObj1, name: name1 } = await createFussyCustObjD(ctx.sourceOrg);
        const { custObj: custObj2, name: name2 } = await createFussyCustObjD(ctx.sourceOrg);

        const config = createBasicConfig(ctx, [custObj1.id, custObj2.id]);

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config, ['y', 'a', 'asdasd', '{zzz}', '{"action": "fix", "message": "((", "changeFields": [{"field": "Fussy_Field_1__c", "value": null}]}', '{"action": "fix", "message": "Field \'Fussy_Field_1__c\'  can\'t be", "changeFields": [{"field": "Fussy_Field_1__c", "value": null}]}']);

        const newCustObjId1 = assertRecordMigrated(parsedOutput, custObj1.id);
        const newCustObjId2 = assertRecordMigrated(parsedOutput, custObj2.id);

        const newCustObj1 = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjId1);
        expect(newCustObj1.Name).toEqual(name1);

        const newCustObj2 = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjId2);
        expect(newCustObj2.Name).toEqual(name2);

        expect(capturedOutput.find(e => e.type === 'using_solver' && e.data?.solverAction === 'fix' && e.data?.error?.includes('Field \'Fussy_Field_1__c\'  can\'t be'))).toBeDefined();
    }),

    scenario('migrate record with error - automatically skip record', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id], {
            solvers: [
                {
                    action: 'skip',
                    message: CONTRACT_STATUS_ERROR
                }
            ]
        });

        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordSkipped(parsedOutput, contract.id);

        const newAccountId = assertRecordMigrated(parsedOutput, account.id);

        // should be able to query the new account record
        const newAccount = await retrieveRecord(ctx.targetOrg, 'Account', newAccountId);
        expect(newAccount.Name).toEqual('Cloud Kicks');
    }),

    scenario('migrate record with error - manually skip record', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id]);

        const { parsedOutput } = await ctx.runMigration(config, ['y', 's']);

        assertRecordSkipped(parsedOutput, contract.id);

        const newAccountId = assertRecordMigrated(parsedOutput, account.id);

        // should be able to query the new account record
        const newAccount = await retrieveRecord(ctx.targetOrg, 'Account', newAccountId);
        expect(newAccount.Name).toEqual('Cloud Kicks');
    }),

    scenario('migrate record with error - automatically match duplicate record', async (ctx: E2EContext) => {
        const { externalId, sourceRecord, targetRecord } = await createDuplicateCustObjCs(ctx.sourceOrg, ctx.targetOrg);

        const config = createBasicConfig(ctx, [sourceRecord.id], {
            solvers: [
                {
                    action: 'match',
                    message: 'duplicate value found: External_Id__c duplicates value on record with id: ([a-zA-Z0-9]{15,18})'
                }
            ]
        });

        const { parsedOutput } = await ctx.runMigration(config);

        const newCustObjCId = assertRecordMappedTo(parsedOutput, sourceRecord.id, targetRecord.id);

        // should be able to query the new custom object C record
        const newCustObjC = await retrieveRecord(ctx.targetOrg, 'Custom_Object_C__c', newCustObjCId);
        expect(newCustObjC.External_Id__c).toEqual(externalId);
    }),

    scenario('migrate record with error - manually match duplicate record', async (ctx: E2EContext) => {
        const { externalId, sourceRecord, targetRecord } = await createDuplicateCustObjCs(ctx.sourceOrg, ctx.targetOrg);

        const config = createBasicConfig(ctx, [sourceRecord.id]);

        const { parsedOutput } = await ctx.runMigration(config, ['y', 'm', targetRecord.id]);

        const newCustObjCId = assertRecordMappedTo(parsedOutput, sourceRecord.id, targetRecord.id);

        // should be able to query the new custom object C record
        const newCustObjC = await retrieveRecord(ctx.targetOrg, 'Custom_Object_C__c', newCustObjCId);
        expect(newCustObjC.External_Id__c).toEqual(externalId);
    }),

    scenario('migrate record with error - manually retry insert', async (ctx: E2EContext) => {
        const { externalId, sourceRecord, targetRecord } = await createDuplicateCustObjCs(ctx.sourceOrg, ctx.targetOrg);

        const config = createBasicConfig(ctx, [sourceRecord.id]);

        const { parsedOutput } = await ctx.runMigration(config, async (ioEvent, sendInput) => {
            if (ioEvent.category === 'input' && ioEvent.type === 'confirm_migration') {
                sendInput('y');
            } else if (ioEvent.category === 'input' && ioEvent.type === 'insert_error') {
                expect(ioEvent.data.error).toContain('duplicate value found: External_Id__c duplicates value on record with id:');
                // delete record from Org B
                await ctx.targetOrg.delete('Custom_Object_C__c', targetRecord.id);
                // retry insert
                sendInput('r');
            }
        });

        const newCustObjCId = assertRecordMigrated(parsedOutput, sourceRecord.id);

        // should be able to query the new custom object C record
        const newCustObjC = await retrieveRecord(ctx.targetOrg, 'Custom_Object_C__c', newCustObjCId);
        expect(newCustObjC.External_Id__c).toEqual(externalId);

        expect(parsedOutput.errors).toHaveProperty(sourceRecord.id);
        expect(parsedOutput.errors[sourceRecord.id]).toHaveLength(1);
        expect(parsedOutput.errors[sourceRecord.id][0].fixed).toBeTruthy();
    }),

    scenario('manually retry all records', async (ctx: E2EContext) => {
        const count = 5;
        const records1 = [];
        for (let i = 0; i < count; i++) {
            const externalId = `ext-${Math.random()}`;
            const record = await createRecord(ctx.sourceOrg, 'Custom_Object_C__c', { External_Id__c: externalId });
            records1.push({
                id: record.id,
                externalId
            });
        }
        const records2: any[] = [];
        for (const record of records1) {
            const record2 = await createRecord(ctx.targetOrg, 'Custom_Object_C__c', { External_Id__c: record.externalId });
            records2.push({
                id: record2.id,
                externalId: record.externalId
            });
        }

        const config = createBasicConfig(ctx, records1.map(r => r.id));

        let retryCount = 0;
        const { parsedOutput } = await ctx.runMigration(config, async (ioEvent, sendInput) => {
            if (ioEvent.category === 'input' && ioEvent.type === 'confirm_migration') {
                sendInput('y');
            } else if (ioEvent.category === 'input' && ioEvent.type === 'insert_error') {
                retryCount++;
                expect(retryCount).toBe(1);
                expect(ioEvent.data.error).toContain('duplicate value found: External_Id__c duplicates value on record with id:');
                // delete records from Org B
                for (const record of records2) {
                    await ctx.targetOrg.delete('Custom_Object_C__c', record.id);
                }
                // retry insert for all records
                sendInput('ra');
            }
        });
        expect(retryCount).toBe(1);

        for (const record of records1) {
            assertRecordMigrated(parsedOutput, record.id);
        }
    }),

    scenario('manually skip all failing records in a batch', async (ctx: E2EContext) => {
        const duplicated = await createDuplicatedCustomObjects(ctx, 5);
        // The contract fails on its status one dependency level later - in a batch
        // of its own, which skip all does not reach.
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [...duplicated, contract.id]);

        const prompted: string[] = [];
        const { parsedOutput } = await ctx.runMigration(config, async (ioEvent, sendInput) => {
            if (ioEvent.category === 'input' && ioEvent.type === 'confirm_migration') {
                sendInput('y');
            } else if (ioEvent.category === 'input' && ioEvent.type === 'insert_error') {
                prompted.push(ioEvent.data.recordId);
                sendInput(ioEvent.data.recordId === contract.id ? 's' : 'sa');
            }
        });
        // one question for the five duplicates, one for the contract
        expect(prompted).toHaveLength(2);
        expect(prompted[1]).toBe(contract.id);

        for (const recordId of [...duplicated, contract.id]) {
            assertRecordSkipped(parsedOutput, recordId);
            expect(parsedOutput.errors[recordId][0].fixed).toBeFalsy();
        }
        assertRecordMigrated(parsedOutput, account.id);
    }),

    scenario('auto skip failing records until end of run', async (ctx: E2EContext) => {
        const duplicated = await createDuplicatedCustomObjects(ctx, 3);
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [...duplicated, contract.id]);

        let promptCount = 0;
        const { parsedOutput } = await ctx.runMigration(config, async (ioEvent, sendInput) => {
            if (ioEvent.category === 'input' && ioEvent.type === 'confirm_migration') {
                sendInput('y');
            } else if (ioEvent.category === 'input' && ioEvent.type === 'insert_error') {
                promptCount++;
                sendInput('as');
            }
        });
        // the contract, in a later batch, is skipped without asking too
        expect(promptCount).toBe(1);

        for (const recordId of [...duplicated, contract.id]) {
            assertRecordSkipped(parsedOutput, recordId);
            expect(parsedOutput.errors[recordId][0].fixed).toBeFalsy();
        }
        assertRecordMigrated(parsedOutput, account.id);
    }),

    scenario('migrate record with error - quit and save results so far', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id]);

        const { parsedOutput } = await ctx.runMigration(config, ['y', 'h']);

        // check if Account was migrated
        const newAccountId = assertRecordMigrated(parsedOutput, account.id);

        // run migration again, for Account
        config.recordIds = [account.id];
        const { parsedOutput: parsedOutput2 } = await ctx.runMigration(config, ['y']);

        // Account should not be migrated again
        assertRecordMappedTo(parsedOutput2, account.id, newAccountId);
    }),

    scenario('match not found, create new record', async (ctx: E2EContext) => {
        const account1Name = `Cloud Kicks ${Math.random()}`;
        const account2Name = `ACME ${Math.random()}`;

        const account1 = await createAccount(ctx.sourceOrg, account1Name);
        const account2 = await createAccount(ctx.sourceOrg, account2Name);
        const account1B = await createAccount(ctx.targetOrg, account1Name);

        const config = createBasicConfig(ctx, [account1.id, account2.id], {
            matchers: [...defaultMatchers, {
                sObjectType: 'Account',
                fieldMappings: [
                    { sourceField: 'Name', targetField: 'Name' }
                ],
                whenMissing: 'create'
            }]
        });

        const { parsedOutput } = await ctx.runMigration(config, confirmMigration((recordCounts) => {
            expect(recordCounts).toHaveProperty('Account');
            expect(recordCounts.Account).toBe(2);

            expect(recordCounts).toHaveProperty('matchers');
            const matchers = recordCounts.matchers;
            expect(matchers).toHaveProperty('Account');
            expect(matchers.Account.whenMissing).toBe('create');
        }));

        assertRecordMappedTo(parsedOutput, account1.id, account1B.id);

        const newAccount2Id = assertRecordMigrated(parsedOutput, account2.id);

        // should be able to query the new account record
        const newAccount2 = await retrieveRecord(ctx.targetOrg, 'Account', newAccount2Id);
        expect(newAccount2.Name).toEqual(account2Name);
    }),

    scenario('match not found, skip record', async (ctx: E2EContext) => {
        const account1Name = `Cloud Kicks ${Math.random()}`;
        const account2Name = `ACME ${Math.random()}`;

        const account1 = await createAccount(ctx.sourceOrg, account1Name);
        const account2 = await createAccount(ctx.sourceOrg, account2Name);
        const account1B = await createAccount(ctx.targetOrg, account1Name);

        const config = createBasicConfig(ctx, [account1.id, account2.id], {
            matchers: [...defaultMatchers, {
                sObjectType: 'Account',
                fieldMappings: [
                    { sourceField: 'Name', targetField: 'Name' }
                ],
                whenMissing: 'skip'
            }]
        });

        const { parsedOutput } = await ctx.runMigration(config, confirmMigration((recordCounts) => {
            expect(recordCounts).toHaveProperty('Account');
            expect(recordCounts.Account).toBe(2);

            expect(recordCounts).toHaveProperty('matchers');
            const matchers = recordCounts.matchers;
            expect(matchers).toHaveProperty('Account');
            expect(matchers.Account.whenMissing).toBe('skip');
        }));

        assertRecordMappedTo(parsedOutput, account1.id, account1B.id);

        assertRecordSkipped(parsedOutput, account2.id);

        // should not be able to query the new account record by account name
        const newAccount2 = await ctx.targetOrg.findIds('Account', { Name: account2Name });
        expect(newAccount2.length).toBe(0);
    }),

    scenario('use history for both primary and secondary records', async (ctx: E2EContext) => {
        const account1Name = `Cloud Kicks ${Math.random()}`;
        const contactName = `John Doe ${Math.random()}`;

        const account = await createAccount(ctx.sourceOrg, account1Name);
        const contact = await createRecord(ctx.sourceOrg, 'Contact', { AccountId: account.id, LastName: contactName });

        const config = createBasicConfig(ctx, [contact.id]);

        const { parsedOutput } = await ctx.runMigration(config);

        const newContactId = assertRecordMigrated(parsedOutput, contact.id);

        // should be able to query the new contact record
        const newContact = await retrieveRecord(ctx.targetOrg, 'Contact', newContactId);
        expect(newContact.LastName).toEqual(contactName);

        const newAccountId = assertRecordMigrated(parsedOutput, account.id);

        // should be able to query the new account record
        const newAccount = await retrieveRecord(ctx.targetOrg, 'Account', newAccountId);
        expect(newAccount.Name).toEqual(account1Name);

        // run migration again with new contact
        const contact2 = await createRecord(ctx.sourceOrg, 'Contact', { AccountId: account.id, LastName: contactName });

        config.recordIds = [contact2.id];

        const { parsedOutput: parsedOutput2 } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput2, contact2.id);

        assertRecordMappedTo(parsedOutput2, account.id, newAccountId);
    }),

    scenario('confirmation reports records already migrated in a previous run', async (ctx: E2EContext) => {
        const accountName = `Cloud Kicks ${Math.random()}`;
        const account = await createAccount(ctx.sourceOrg, accountName);
        const contact = await createRecord(ctx.sourceOrg, 'Contact', { AccountId: account.id, LastName: `John Doe ${Math.random()}` });

        const config = createBasicConfig(ctx, [contact.id]);

        const { parsedOutput } = await ctx.runMigration(config, confirmMigration((confirmationData) => {
            // nothing has been migrated yet
            expect(confirmationData.alreadyMigrated).toEqual({});
        }));

        assertRecordMigrated(parsedOutput, contact.id);
        assertRecordMigrated(parsedOutput, account.id);

        // run again with a second contact - the account and the first contact are
        // in history now, so only the new contact is left to migrate
        const contact2 = await createRecord(ctx.sourceOrg, 'Contact', { AccountId: account.id, LastName: `Jane Doe ${Math.random()}` });

        config.recordIds = [contact.id, contact2.id];

        const { parsedOutput: parsedOutput2 } = await ctx.runMigration(config, confirmMigration((confirmationData) => {
            expect(confirmationData.alreadyMigrated.Account).toBe(1);
            expect(confirmationData.alreadyMigrated.Contact).toBe(1);
            // the already migrated records are not part of the records to migrate
            expect(confirmationData.Contact).toBe(1);
            expect(confirmationData.Account).toBeUndefined();
        }));

        assertRecordMigrated(parsedOutput2, contact2.id);
    }),

    scenario('no confirmation is asked when there is nothing left to migrate', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, `Cloud Kicks ${Math.random()}`);

        const config = createBasicConfig(ctx, [account.id]);

        const { parsedOutput } = await ctx.runMigration(config, confirmMigration());
        const newAccountId = assertRecordMigrated(parsedOutput, account.id);

        // Everything the second run fetches is in history already, so there is
        // nothing to confirm. The empty input queue fails the run on any prompt.
        const { parsedOutput: parsedOutput2, capturedOutput } = await ctx.runMigration(config, []);

        expect(capturedOutput.some(event => event.type === 'confirm_migration')).toBe(false);
        expect(capturedOutput.some(event => event.type === 'nothing_to_migrate')).toBe(true);
        assertRecordMappedTo(parsedOutput2, account.id, newAccountId);
    }),

    scenario('fix column automatically with modifying current value', async (ctx: E2EContext) => {
        const { externalId, sourceRecord, targetRecord } = await createDuplicateCustObjCs(ctx.sourceOrg, ctx.targetOrg);

        const config = createBasicConfig(ctx, [sourceRecord.id], {
            solvers: [
                {
                    action: 'append_random',
                    message: 'duplicate value found: External_Id__c duplicates value on record',
                    changeFields: [
                        {
                            field: 'External_Id__c',
                            length: 4
                        }
                    ]
                }
            ]
        });

        const { parsedOutput } = await ctx.runMigration(config);

        const newCustObjCId = assertRecordMigrated(parsedOutput, sourceRecord.id);

        // should be able to query the new record
        const newCustObjC = await retrieveRecord(ctx.targetOrg, 'Custom_Object_C__c', newCustObjCId);
        expect(newCustObjC.External_Id__c).not.toEqual(externalId);
        expect(newCustObjC.External_Id__c).toMatch(new RegExp(`^${externalId}\\.[a-z0-9]{4}$`));

        // error should be logged
        expect(parsedOutput).toHaveProperty('errors');
        expect(parsedOutput.errors).toHaveProperty(sourceRecord.id);
        expect(parsedOutput.errors[sourceRecord.id]).toHaveLength(1);
        expect(parsedOutput.errors[sourceRecord.id][0].message).toEqual(`duplicate value found: External_Id__c duplicates value on record with id: ${targetRecord.id}`);
    }),

    scenario('more than 10 chunks', async (ctx: E2EContext) => {
        const recordSpecs: [string, any][] = [
            ['Account', { Name: 'Cloud Kicks' }],
            ['Contact', { FirstName: 'Spider', LastName: 'Jerusalem' }],
            ['Campaign', { Name: 'Cloud Kicks Campaign' }],
            ['Case', { Subject: 'Cloud Kicks Case 1' }],
            ['Lead', { FirstName: 'Spider', LastName: 'Jerusalem', Company: 'Cloud Kicks' }],
            ['Opportunity', { Name: 'Cloud Kicks Opportunity', StageName: 'Prospecting', CloseDate: new Date() }],
            ['Task', { Subject: 'Cloud Kicks Task' }],
            ['Event', { Subject: 'Cloud Kicks Event', StartDateTime: new Date(), EndDateTime: new Date() }],
            ['Custom_Object_C__c', { Name: 'Cloud Kicks Custom Object C' }],
            ['Custom_Object_D__c', { Name: 'Cloud Kicks Custom Object D' }],
            ['WorkOrder', {}]
        ];

        const recordIds: string[] = [];
        for (const [sObjectType, fields] of recordSpecs) {
            const record = await createRecord(ctx.sourceOrg, sObjectType, fields);
            recordIds.push(record.id);
        }

        const config = createBasicConfig(ctx, recordIds);

        const { parsedOutput } = await ctx.runMigration(config);

        for (const recordId of recordIds) {
            assertRecordMigrated(parsedOutput, recordId);
        }
    }),

    scenario('failed later update, solved', async (ctx: E2EContext) => {
        const custObjD = await createRecord(ctx.sourceOrg, 'Custom_Object_D__c', { Fussy_Field_1__c: 'fail' });

        const config = createBasicConfig(ctx, [custObjD.id], {
            solvers: [fixAlwaysFailsSolver]
        });

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config);

        const newCustObjDId = assertRecordMigrated(parsedOutput, custObjD.id);

        // Restoring the stashed value in the update pass hits the same validation
        // rule the insert did, and the same solver gets it past - so the field holds
        // the solver's value rather than the update having failed on it.
        const newCustObjD = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjDId);
        expect(newCustObjD.Fussy_Field_1__c).toEqual('ok');

        // The output still has to say the source value did not survive: the error is
        // reported, marked fixed, naming the solver that dealt with it.
        const updateErrors = parsedOutput.errors[custObjD.id].filter((error: any) => error.phase === 'update');
        expect(updateErrors).toHaveLength(1);
        expect(updateErrors[0].message).toContain('Always fails on org B');
        expect(updateErrors[0].fixed).toBe(true);
        expect(updateErrors[0].solver).toMatchObject({ action: 'fix' });
        // and it has to say what the update was writing: the message names the rule,
        // only the payload names the value that tripped it.
        expect(updateErrors[0].fields).toMatchObject({ Fussy_Field_1__c: 'fail' });

        // the record was sent again with what the solver changed
        expect(capturedOutput.filter(e => e.type === 'updating_record')).toHaveLength(2);
    }),

    scenario('failed later update, skipped by the user', async (ctx: E2EContext) => {
        // Fussy_Field_2__c is refused on update and only on update, so the record
        // inserts and then refuses every update the run sends it.
        const custObjD = await createRecord(ctx.sourceOrg, 'Custom_Object_D__c', { Fussy_Field_1__c: 'fail', Fussy_Field_2__c: 'locked' });

        const config = createBasicConfig(ctx, [custObjD.id], {
            solvers: [fixAlwaysFailsSolver]
        });

        // No solver can act on the locked field, so the failure goes to the user
        // just as an insert failure does, and they leave it alone.
        let prompts = 0;
        const { parsedOutput, capturedOutput } = await ctx.runMigration(config, (ioEvent, sendInput) => {
            if (ioEvent.type === 'confirm_migration') {
                sendInput('y');
            } else if (ioEvent.type === 'update_error' && ioEvent.data?.recordId) {
                prompts++;
                expect(ioEvent.data.error).toContain('locked after creation');
                sendInput('s');
            }
        });
        expect(prompts).toBe(1);

        const newCustObjDId = assertRecordMigrated(parsedOutput, custObjD.id);

        const newCustObjD = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjDId);
        expect(newCustObjD.Fussy_Field_1__c).toEqual('ok');

        // Nothing about this record's update is going to work now - the output has
        // to say so, or the run looks clean while the target field is left holding
        // the solver's value.
        const updateErrors = parsedOutput.errors[custObjD.id].filter((error: any) => error.phase === 'update');
        expect(updateErrors).toHaveLength(1);
        expect(updateErrors[0].message).toContain('locked after creation');
        expect(updateErrors[0].fixed).toBe(false);
        expect(updateErrors[0].fields).toMatchObject({ Fussy_Field_1__c: 'fail' });

        // and the record is not sent again: the second attempt would be rejected for
        // the same reason and reported all over again.
        expect(capturedOutput.filter(e => e.type === 'updating_record')).toHaveLength(1);
    }),

    scenario('failed later update, fixed by the user', async (ctx: E2EContext) => {
        const custObjD = await createRecord(ctx.sourceOrg, 'Custom_Object_D__c', { Fussy_Field_1__c: 'fail', Fussy_Field_2__c: 'locked' });

        const config = createBasicConfig(ctx, [custObjD.id], {
            solvers: [fixAlwaysFailsSolver]
        });

        // The user unlocks the field the org refuses the update on. There is no
        // later pass to stash the old value in - this is that pass - so the value
        // they give is simply what the next attempt sends.
        let prompts = 0;
        const { parsedOutput } = await ctx.runMigration(config, (ioEvent, sendInput) => {
            if (ioEvent.type === 'confirm_migration') {
                sendInput('y');
            } else if (ioEvent.type === 'update_error' && ioEvent.data?.recordId) {
                prompts++;
                expect(ioEvent.data.error).toContain('locked after creation');
                sendInput('f');
            } else if (ioEvent.type === 'update_error') {
                sendInput(JSON.stringify({ Fussy_Field_2__c: 'unlocked' }));
            }
        });
        expect(prompts).toBe(1);

        const newCustObjDId = assertRecordMigrated(parsedOutput, custObjD.id);

        const newCustObjD = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newCustObjDId);
        expect(newCustObjD.Fussy_Field_2__c).toEqual('unlocked');
        // the solver still has the last word on the field it acts on
        expect(newCustObjD.Fussy_Field_1__c).toEqual('ok');

        // The error is reported as dealt with, naming the fix the user made - the
        // same shape a configured solver's fix is reported in.
        const updateErrors = parsedOutput.errors[custObjD.id].filter((error: any) => error.phase === 'update');
        const lockedError = updateErrors.find((error: any) => error.message.includes('locked after creation'));
        expect(lockedError.fixed).toBe(true);
        expect(lockedError.solver).toMatchObject({
            action: 'fix',
            changeFields: [{ field: 'Fussy_Field_2__c', value: 'unlocked' }]
        });
    }),

    scenario('match by wrong field', async (ctx: E2EContext) => {
        const accountName = `Cloud Kicks ${Math.random()}`;
        const account1 = await createAccount(ctx.sourceOrg, accountName);
        await createAccount(ctx.targetOrg, accountName);

        const config = createBasicConfig(ctx, [account1.id], {
            matchers: [...defaultMatchers, {
                sObjectType: 'Account',
                fieldMappings: [
                    { sourceField: 'Ugabuga', targetField: 'Ugabuga' }
                ]
            }]
        });

        // the migration fails before touching any record
        await expect(ctx.runMigration(config)).rejects.toThrow();
    }),

    scenario('value lookup fetches the records a text field names by value', async (ctx: E2EContext) => {
        // External_Id__c holds at most 32 characters.
        const ref = `vl-${Math.random().toString(36).slice(2, 14)}`;
        const account = await createRecord(ctx.sourceOrg, 'Account', { Name: 'Cloud Kicks', Related_Ref__c: ref });
        const accountWithoutRef = await createAccount(ctx.sourceOrg);
        // A and B have required lookups in the live orgs, so C leads to them the
        // way it does in 'migrate record - complex': C -> A -> B -> C.
        const custObjC = await createRecord(ctx.sourceOrg, 'Custom_Object_C__c', { External_Id__c: ref });
        const custObjB = await createRecord(ctx.sourceOrg, 'Custom_Object_B__c', { Lookup_to_C__c: custObjC.id });
        const custObjA = await createRecord(ctx.sourceOrg, 'Custom_Object_A__c', { Lookup_to_B__c: custObjB.id });
        await ctx.sourceOrg.update('Custom_Object_C__c', { Id: custObjC.id, Lookup_to_A__c: custObjA.id });

        const config = createBasicConfig(ctx, [account.id, accountWithoutRef.id], {
            valueLookups: {
                Account: [{ field: 'Related_Ref__c', sObjectType: 'Custom_Object_C__c', matchField: 'External_Id__c' }]
            }
        });
        const { parsedOutput } = await ctx.runMigration(config);

        const newAccountId = assertRecordMigrated(parsedOutput, account.id);
        assertRecordMigrated(parsedOutput, accountWithoutRef.id);
        const newCustObjCId = assertRecordMigrated(parsedOutput, custObjC.id);
        // ...and what the looked-up record leads to, as with any other fetched record.
        const newCustObjAId = assertRecordMigrated(parsedOutput, custObjA.id);
        assertRecordMigrated(parsedOutput, custObjB.id);

        // The value goes across as it is, so it still ties the two together.
        expect((await retrieveRecord(ctx.targetOrg, 'Account', newAccountId)).Related_Ref__c).toEqual(ref);
        const newCustObjC = await retrieveRecord(ctx.targetOrg, 'Custom_Object_C__c', newCustObjCId);
        expect(newCustObjC.External_Id__c).toEqual(ref);
        expect(newCustObjC.Lookup_to_A__c).toEqual(newCustObjAId);
    }),

    scenario('value lookup with includeChildren fetches the records that name it', async (ctx: E2EContext) => {
        const { ref, custObjC, naming1, naming2, unrelated } = await createValueLookupChildren(ctx.sourceOrg);

        const config = createBasicConfig(ctx, [custObjC.id], { valueLookups: VALUE_LOOKUP_WITH_CHILDREN });
        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, custObjC.id);
        for (const naming of [naming1, naming2]) {
            const newId = assertRecordMigrated(parsedOutput, naming.id);
            expect((await retrieveRecord(ctx.targetOrg, 'Account', newId)).Related_Ref__c).toEqual(ref);
        }
        assertRecordNotMigrated(parsedOutput, unrelated.id);
    }),

    scenario('value lookup children stop at the depth limit', async (ctx: E2EContext) => {
        const { custObjC, naming1 } = await createValueLookupChildren(ctx.sourceOrg);

        const config = createBasicConfig(ctx, [custObjC.id], { valueLookups: VALUE_LOOKUP_WITH_CHILDREN, relatedRecordDepthLimit: 1 });
        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, custObjC.id);
        assertRecordNotMigrated(parsedOutput, naming1.id);
    }),

    scenario('find ids inside text', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const custObjD = await createRecord(ctx.sourceOrg, 'Custom_Object_D__c', {});

        const case1 = await createRecord(ctx.sourceOrg, 'Case', {
            Description: `Here's an Id for you: ${account.id} and here's another one: ${custObjD.id}, what are you gonna do? Also: interinstitutional counterculturalism psychoanalytically constitutionalizes neuropsychological overclassification, counterquestioning lumpenproletariats.`
        });

        const config = createBasicConfig(ctx, [case1.id]);

        const { parsedOutput } = await ctx.runMigration(config);

        const newCase1Id = assertRecordMigrated(parsedOutput, case1.id);
        const newAccountId = assertRecordMigrated(parsedOutput, account.id);
        const newCustObjDId = assertRecordMigrated(parsedOutput, custObjD.id);

        const newCase1 = await retrieveRecord(ctx.targetOrg, 'Case', newCase1Id);
        expect(newCase1.Description).toBe(`Here's an Id for you: ${newAccountId} and here's another one: ${newCustObjDId}, what are you gonna do? Also: interinstitutional counterculturalism psychoanalytically constitutionalizes neuropsychological overclassification, counterquestioning lumpenproletariats.`);
    }),

    scenario('invalid record id in field', async (ctx: E2EContext) => {
        const case1 = await createRecord(ctx.sourceOrg, 'Case', {
            Description: `This record does not exist: 001J6000002UKyHIAW`
        });

        const config = createBasicConfig(ctx, [case1.id]);

        const { parsedOutput } = await ctx.runMigration(config);

        const newCase1Id = assertRecordMigrated(parsedOutput, case1.id);

        const newCase1 = await retrieveRecord(ctx.targetOrg, 'Case', newCase1Id);
        expect(newCase1.Description).toBe(`This record does not exist: 001J6000002UKyHIAW`);
    }),

    scenario('record references self', async (ctx: E2EContext) => {
        const case1 = await createRecord(ctx.sourceOrg, 'Case', {});

        await ctx.sourceOrg.update('Case', {
            Id: case1.id,
            Description: `This is my id: ${case1.id}`
        });

        const config = createBasicConfig(ctx, [case1.id]);

        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, case1.id);
    }),

    scenario('circular relationship in text fields', async (ctx: E2EContext) => {
        const caseA = await createRecord(ctx.sourceOrg, 'Case', {});

        const caseB = await createRecord(ctx.sourceOrg, 'Case', {
            Description: `I like ${caseA.id}`
        });

        const caseC = await createRecord(ctx.sourceOrg, 'Case', {
            Description: `And I like ${caseB.id}`
        });

        await ctx.sourceOrg.update('Case', {
            Id: caseA.id,
            Description: `But I like ${caseC.id} better`
        });

        const config = createBasicConfig(ctx, [caseA.id, caseB.id, caseC.id]);

        const { parsedOutput } = await ctx.runMigration(config);

        const newCaseAId = assertRecordMigrated(parsedOutput, caseA.id);
        const newCaseBId = assertRecordMigrated(parsedOutput, caseB.id);
        const newCaseCId = assertRecordMigrated(parsedOutput, caseC.id);

        const newCaseA = await retrieveRecord(ctx.targetOrg, 'Case', newCaseAId);
        expect(newCaseA.Description).toBe(`But I like ${newCaseCId} better`);

        const newCaseB = await retrieveRecord(ctx.targetOrg, 'Case', newCaseBId);
        expect(newCaseB.Description).toBe(`I like ${newCaseAId}`);

        const newCaseC = await retrieveRecord(ctx.targetOrg, 'Case', newCaseCId);
        expect(newCaseC.Description).toBe(`And I like ${newCaseBId}`);
    }),

    scenario('circular relationship through a required lookup', async (ctx: E2EContext) => {
        // The contract waits on account1 through AccountId, which is required;
        // both accounts wait on the contract through Description, and account1
        // on account2 through ParentId. Left to how the records sit in the
        // cycle, the contract - one field, on as many cycles as account1 - is
        // the one to free, so only a required lookup being honoured as one
        // makes the scan free account1 instead.
        const account1 = await createAccount(ctx.sourceOrg);
        const account2 = await createAccount(ctx.sourceOrg);
        const contract = await createContract(ctx.sourceOrg, account1.id);
        await ctx.sourceOrg.update('Account', { Id: account1.id, ParentId: account2.id, Description: `Contract: ${contract.id}` });
        await ctx.sourceOrg.update('Account', { Id: account2.id, Description: `Contract: ${contract.id}` });

        const config = createBasicConfig(ctx, [account1.id, account2.id, contract.id]);

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config);

        const cleared = capturedOutput
            .filter(event => event.type === 'found_circular_dependency')
            .flatMap(event => event.data?.toClear ?? []);
        expect(cleared).toEqual(expect.arrayContaining([
            { recordId: account1.id, field: 'Description' },
            { recordId: account1.id, field: 'ParentId' }
        ]));
        expect(cleared.filter((clear: any) => clear.recordId === contract.id)).toEqual([]);

        const newAccount1Id = assertRecordMigrated(parsedOutput, account1.id);
        const newAccount2Id = assertRecordMigrated(parsedOutput, account2.id);
        const newContractId = assertRecordMigrated(parsedOutput, contract.id);

        const newContract = await retrieveRecord(ctx.targetOrg, 'Contract', newContractId);
        expect(newContract.AccountId).toBe(newAccount1Id);

        // What was cleared on account1 is put back by the update pass.
        const newAccount1 = await retrieveRecord(ctx.targetOrg, 'Account', newAccount1Id);
        expect(newAccount1.ParentId).toBe(newAccount2Id);
        expect(newAccount1.Description).toBe(`Contract: ${newContractId}`);

        const newAccount2 = await retrieveRecord(ctx.targetOrg, 'Account', newAccount2Id);
        expect(newAccount2.Description).toBe(`Contract: ${newContractId}`);
    }),

    scenario('migrate a file', async (ctx: E2EContext) => {
        const file = await createFile(ctx.sourceOrg, 'Test Document', 'Hello World');

        const config = createBasicConfig(ctx, [file.versionId]);

        const { parsedOutput } = await ctx.runMigration(config);

        const newVersionId = assertRecordMigrated(parsedOutput, file.versionId);
        expect(await readFile(ctx.targetOrg, newVersionId)).toBe('Hello World');

        const newVersion = await retrieveRecord(ctx.targetOrg, 'ContentVersion', newVersionId);
        expect(newVersion.Title).toBe('Test Document');
        // The target creates a ContentDocument of its own to hold the file - nothing
        // can insert one - and the source document id is mapped onto it, so anything
        // pointing at the file resolves.
        expect(newVersion.ContentDocumentId).toBeTruthy();
        expect(newVersion.ContentDocumentId).not.toBe(file.documentId);
        assertRecordMappedTo(parsedOutput, file.documentId, newVersion.ContentDocumentId);
    }),

    scenario('migrate a file attached to a record', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, `Files Inc ${Math.random()}`);
        const file = await createFile(ctx.sourceOrg, 'Contract Scan', 'scanned pages');
        await attachFile(ctx.sourceOrg, file.documentId, account.id);

        const config = createBasicConfig(ctx, [account.id], {
            relationships: {
                Account: [{ name: 'ContentDocumentLinks' }]
            }
        });

        const { parsedOutput } = await ctx.runMigration(config);

        const newAccountId = assertRecordMigrated(parsedOutput, account.id);
        const newDocumentId = assertRecordMigrated(parsedOutput, file.documentId);

        const links = await ctx.targetOrg.query(
            `SELECT ContentDocumentId FROM ContentDocumentLink WHERE LinkedEntityId = '${newAccountId}'`
        );
        expect(links.records.map((link: any) => link.ContentDocumentId)).toEqual([newDocumentId]);

        const versions = await ctx.targetOrg.query(`SELECT Id FROM ContentVersion WHERE ContentDocumentId = '${newDocumentId}'`);
        expect(versions.records).toHaveLength(1);
        expect(await readFile(ctx.targetOrg, versions.records[0].Id)).toBe('scanned pages');
    }),

    scenario('migrate a file through an export', async (ctx: E2EContext) => {
        const file = await createFile(ctx.sourceOrg, 'Exported Document', 'round trip');

        await ctx.runMigration({
            sourceOrg: ctx.sourceOrg.alias,
            targetFile: './test-output.json',
            recordIds: [file.versionId],
            matchers: defaultMatchers
        });

        const { parsedOutput } = await ctx.runMigration({
            sourceFile: './test-output.json',
            targetOrg: ctx.targetOrg.alias,
            recordIds: [file.versionId],
            matchers: defaultMatchers
        });

        const newVersionId = assertRecordMigrated(parsedOutput, file.versionId);
        expect(await readFile(ctx.targetOrg, newVersionId)).toBe('round trip');
    }),

    scenario('migrate a file attached to a record through a SQLite export', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, `Files Inc ${Math.random()}`);
        const file = await createFile(ctx.sourceOrg, 'Exported Scan', 'exported pages');
        await attachFile(ctx.sourceOrg, file.documentId, account.id);

        await ctx.runMigration({
            sourceOrg: ctx.sourceOrg.alias,
            targetSqlite: 'test-output.db',
            recordIds: [account.id],
            matchers: defaultMatchers,
            relationships: {
                Account: [{ name: 'ContentDocumentLinks' }]
            }
        });

        // The contents travel base64 encoded in an ordinary column, and the document
        // the version belongs to travels with them: the import needs it to map the
        // source document onto the one the target creates for itself.
        const exportedVersion = queryExportedRecords('./test-output.db', 'ContentVersion')
            .find(row => row.Id === file.versionId);
        expect(exportedVersion).toBeDefined();
        expect(Buffer.from(String(exportedVersion.VersionData), 'base64').toString('utf8')).toBe('exported pages');
        expect(exportedVersion.ContentDocumentId).toBe(file.documentId);

        const { parsedOutput } = await ctx.runMigration({
            sourceSqlite: 'test-output.db',
            targetOrg: ctx.targetOrg.alias,
            recordIds: [account.id],
            matchers: defaultMatchers
        });

        const newAccountId = assertRecordMigrated(parsedOutput, account.id);
        const newDocumentId = assertRecordMigrated(parsedOutput, file.documentId);

        const links = await ctx.targetOrg.query(
            `SELECT ContentDocumentId FROM ContentDocumentLink WHERE LinkedEntityId = '${newAccountId}'`
        );
        expect(links.records.map((link: any) => link.ContentDocumentId)).toEqual([newDocumentId]);

        const versions = await ctx.targetOrg.query(`SELECT Id FROM ContentVersion WHERE ContentDocumentId = '${newDocumentId}'`);
        expect(versions.records).toHaveLength(1);
        expect(await readFile(ctx.targetOrg, versions.records[0].Id)).toBe('exported pages');
    }),

    scenario('a file left out of an export is not migrated as the path that served it', async (ctx: E2EContext) => {
        const title = `Left Behind ${Date.now()}`;
        const file = await createFile(ctx.sourceOrg, title, 'never exported');

        await ctx.runMigration({
            sourceOrg: ctx.sourceOrg.alias,
            targetSqlite: 'test-output.db',
            recordIds: [file.versionId],
            matchers: defaultMatchers,
            files: { enabled: false }
        });

        // A retrieve hands back the path of the endpoint serving the file rather than
        // the file, so an export with the contents left behind has to carry nothing
        // at all: that path is an ordinary string to everything downstream, and an
        // import would insert it as the file itself.
        const exportedVersion = queryExportedRecords('./test-output.db', 'ContentVersion')
            .find(row => row.Id === file.versionId);
        expect(exportedVersion).toBeDefined();
        expect(exportedVersion.VersionData ?? null).toBeNull();

        const { parsedOutput } = await ctx.runMigration({
            sourceSqlite: 'test-output.db',
            targetOrg: ctx.targetOrg.alias,
            recordIds: [file.versionId],
            matchers: defaultMatchers,
            fullAuto: { enabled: true, unhandledErrorBehavior: 'skip' }
        }, []);

        // A version carrying no file is not one the target will take.
        assertRecordSkipped(parsedOutput, file.versionId);
        const versions = await ctx.targetOrg.query(`SELECT Id FROM ContentVersion WHERE Title = '${title}'`);
        expect(versions.records).toHaveLength(0);
    }),

    scenario('file over the size limit is migrated without its contents', async (ctx: E2EContext) => {
        const file = await createFile(ctx.sourceOrg, 'Big Document', 'a'.repeat(8192));

        const config = createBasicConfig(ctx, [file.versionId], {
            // ~1 KB, so the 8 KB file is over it
            files: { maxFileSizeMb: 0.001 },
            fullAuto: { enabled: true, unhandledErrorBehavior: 'skip' }
        });

        const { capturedOutput } = await ctx.runMigration(config, []);

        const tooLarge = capturedOutput.filter(event => event.type === 'file_too_large');
        expect(tooLarge).toHaveLength(1);
        expect(tooLarge[0].data.recordId).toBe(file.versionId);
        expect(capturedOutput.filter(event => event.type === 'downloading_file')).toHaveLength(0);
    }),

    scenario('write output to log file', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');

        const config = createBasicConfig(ctx, [account.id]);

        const { parsedOutput } = await ctx.runMigration(config, ['y'], 'test-output.log');

        const newAccountId = assertRecordMigrated(parsedOutput, account.id);

        expect(hasSavedRecord(readLogEvents('test-output.log'), newAccountId)).toBe(true);

        // run another migration to check that the log file is overwritten
        const account2 = await createAccount(ctx.sourceOrg, 'Cloud Kicks 2');

        const config2 = createBasicConfig(ctx, [account2.id]);

        const { parsedOutput: parsedOutput2 } = await ctx.runMigration(config2, ['y'], 'test-output.log');
        const newAccountId2 = assertRecordMigrated(parsedOutput2, account2.id);

        const logEvents2 = readLogEvents('test-output.log');
        expect(hasSavedRecord(logEvents2, newAccountId2)).toBe(true);
        expect(hasSavedRecord(logEvents2, newAccountId)).toBe(false);
    }),

    scenario('malformed id', async (ctx: E2EContext) => {
        const case1 = await createRecord(ctx.sourceOrg, 'Case', {
            Description: 'Bad Id: 574300075a6OKB0000'
        });

        const config = createBasicConfig(ctx, [case1.id]);

        const { parsedOutput } = await ctx.runMigration(config);
        const newCase1Id = assertRecordMigrated(parsedOutput, case1.id);

        const newCase1 = await retrieveRecord(ctx.targetOrg, 'Case', newCase1Id);
        expect(newCase1.Description).toBe('Bad Id: 574300075a6OKB0000');
    }),

    scenario('limit level of depth for querying related records', async (ctx: E2EContext) => {
        const HIERARCHY_LEVEL = 4;

        const accounts: any[] = [];
        for (let i = 0; i < HIERARCHY_LEVEL; i++) {
            const account = await createRecord(ctx.sourceOrg, 'Account', { Name: `Account ${i}`, ParentId: accounts[i - 1]?.id });
            accounts.push(account);
        }

        const contact = await createRecord(ctx.sourceOrg, 'Contact', {
            FirstName: 'John',
            LastName: 'Doe',
            AccountId: accounts[0].id
        });

        const contact2 = await createRecord(ctx.sourceOrg, 'Contact', {
            FirstName: 'Jane',
            LastName: 'Doe',
            AccountId: accounts[1].id
        });

        const config = createBasicConfig(ctx, [accounts[HIERARCHY_LEVEL - 1].id], {
            relationships: {
                "Account": [
                    {
                        "name": "Contacts"
                    }
                ]
            },
            relatedRecordDepthLimit: HIERARCHY_LEVEL
        });

        const { parsedOutput } = await ctx.runMigration(config);

        for (let i = 0; i < HIERARCHY_LEVEL; i++) {
            assertRecordMigrated(parsedOutput, accounts[i].id);
        }

        // the contact hanging off the deepest account is past the depth limit
        assertRecordNotMigrated(parsedOutput, contact.id);

        assertRecordMigrated(parsedOutput, contact2.id);
    }),

    scenario('fetch related record for a record that is in history', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');

        const config = createBasicConfig(ctx, [account.id]);

        const { parsedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, account.id);

        // create contact
        const contact = await createRecord(ctx.sourceOrg, 'Contact', {
            FirstName: 'John',
            LastName: 'Doe',
            AccountId: account.id
        });

        // run migration with added relationship for Account
        const config2 = createBasicConfig(ctx, [account.id], {
            relationships: {
                "Account": [
                    {
                        "name": "Contacts"
                    }
                ]
            }
        });

        const { parsedOutput: parsedOutput2 } = await ctx.runMigration(config2);

        assertRecordMigrated(parsedOutput2, account.id);

        assertRecordMigrated(parsedOutput2, contact.id);
    }),

    scenario('save history file even if app is closed unexpectedly', async (ctx: E2EContext) => {
        const accountName = `Unique Account ${Date.now()}`;
        const account = await createAccount(ctx.sourceOrg, accountName);
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);

        const config = createBasicConfig(ctx, [contract.id]);

        await ctx.runMigration(config, function (event, sendInput, exit) {
            if (event.type === 'confirm_migration') {
                sendInput('y');
            } else if (event.type === 'insert_error') {
                // close app
                exit();
            }
        });

        const newAccount = await ctx.targetOrg.query(`SELECT Id, Name FROM Account WHERE Name = '${accountName}'`);
        expect(newAccount).toBeDefined();
        expect(newAccount.records.length).toBe(1);

        // run migration again
        const config2 = createBasicConfig(ctx, [contract.id], {
            solvers: [fixContractStatusSolver]
        });
        const { parsedOutput: parsedOutput2 } = await ctx.runMigration(config2);

        assertRecordMappedTo(parsedOutput2, account.id, newAccount.records[0].Id);
    }),

    scenario('migrate to file and from file', async (ctx: E2EContext) => {
        const custObjC = await createRecord(ctx.sourceOrg, 'Custom_Object_C__c', {});
        const custObjB = await createRecord(ctx.sourceOrg, 'Custom_Object_B__c', { Lookup_to_C__c: custObjC.id });
        const custObjA = await createRecord(ctx.sourceOrg, 'Custom_Object_A__c', { Lookup_to_B__c: custObjB.id });

        const configToFile = {
            sourceOrg: ctx.sourceOrg.alias,
            targetFile: 'test-output.json',
            recordIds: [custObjA.id],
            matchers: defaultMatchers
        };

        await ctx.runMigration(configToFile);

        const configFromFile = {
            sourceFile: 'test-output.json',
            targetOrg: ctx.targetOrg.alias,
            recordIds: [custObjA.id],
            matchers: defaultMatchers
        };

        const { parsedOutput } = await ctx.runMigration(configFromFile);

        const newCustObjAId = assertRecordMigrated(parsedOutput, custObjA.id);
        const newCustObjBId = assertRecordMigrated(parsedOutput, custObjB.id);
        const newCustObjCId = assertRecordMigrated(parsedOutput, custObjC.id);

        const newCustObjB = await retrieveRecord(ctx.targetOrg, 'Custom_Object_B__c', newCustObjBId);
        expect(newCustObjB.Lookup_to_C__c).toBe(newCustObjCId);

        const newCustObjA = await retrieveRecord(ctx.targetOrg, 'Custom_Object_A__c', newCustObjAId);
        expect(newCustObjA.Lookup_to_B__c).toBe(newCustObjBId);
    }),

    scenario('migrate to SQLite database and from SQLite database', async (ctx: E2EContext) => {
        const custObjC = await createRecord(ctx.sourceOrg, 'Custom_Object_C__c', {});
        const custObjB = await createRecord(ctx.sourceOrg, 'Custom_Object_B__c', { Lookup_to_C__c: custObjC.id });
        const custObjA = await createRecord(ctx.sourceOrg, 'Custom_Object_A__c', { Lookup_to_B__c: custObjB.id });

        const configToSqlite = {
            sourceOrg: ctx.sourceOrg.alias,
            targetSqlite: 'test-output.db',
            recordIds: [custObjA.id],
            matchers: defaultMatchers
        };

        await ctx.runMigration(configToSqlite);

        // the export is a real, queryable database with one table per SObject type
        expect(fs.existsSync('./test-output.db')).toBe(true);

        const exportedA = queryExportedRecords('./test-output.db', 'Custom_Object_A__c');
        expect(exportedA).toHaveLength(1);
        expect(exportedA[0].Id).toBe(custObjA.id);
        expect(exportedA[0].Lookup_to_B__c).toBe(custObjB.id);

        const exportedB = queryExportedRecords('./test-output.db', 'Custom_Object_B__c');
        expect(exportedB).toHaveLength(1);
        expect(exportedB[0].Id).toBe(custObjB.id);
        expect(exportedB[0].Lookup_to_C__c).toBe(custObjC.id);

        expect(queryExportedRecords('./test-output.db', 'Custom_Object_C__c')).toHaveLength(1);

        // The owner of the records drags User and Profile into the export, and both
        // are matched on a field that cannot be inserted - Name. Fields like that
        // are exported too, or the database would be useless as a migration source.
        const exportedUsers = queryExportedRecords('./test-output.db', 'User');
        expect(exportedUsers.length).toBeGreaterThan(0);
        expect(exportedUsers[0].Name).toBeTruthy();

        const exportedProfiles = queryExportedRecords('./test-output.db', 'Profile');
        expect(exportedProfiles.length).toBeGreaterThan(0);
        expect(exportedProfiles[0].Name).toBeTruthy();

        const configFromSqlite = {
            sourceSqlite: 'test-output.db',
            targetOrg: ctx.targetOrg.alias,
            recordIds: [custObjA.id],
            matchers: defaultMatchers
        };

        const { parsedOutput, capturedOutput } = await ctx.runMigration(configFromSqlite);

        // so the User matcher queries by name rather than issuing a condition-less
        // query and adopting whichever user the target org returns first
        const userMatcherQueries = capturedOutput
            .filter(event => event.type === 'querying_existing_record')
            .map(event => String(event.data?.soql))
            .filter(soql => soql.includes('FROM User WHERE'));
        expect(userMatcherQueries.length).toBeGreaterThan(0);
        for (const soql of userMatcherQueries) {
            expect(soql).toContain('Name = ');
            expect(soql).not.toContain('undefined');
        }

        const newCustObjAId = assertRecordMigrated(parsedOutput, custObjA.id);
        const newCustObjBId = assertRecordMigrated(parsedOutput, custObjB.id);
        const newCustObjCId = assertRecordMigrated(parsedOutput, custObjC.id);

        const newCustObjB = await retrieveRecord(ctx.targetOrg, 'Custom_Object_B__c', newCustObjBId);
        expect(newCustObjB.Lookup_to_C__c).toBe(newCustObjCId);

        const newCustObjA = await retrieveRecord(ctx.targetOrg, 'Custom_Object_A__c', newCustObjAId);
        expect(newCustObjA.Lookup_to_B__c).toBe(newCustObjBId);
    }),

    scenario('SQLite round trip preserves text, number, boolean and date fields', async (ctx: E2EContext) => {
        const accountName = `Sqlite Account ${Date.now()}`;
        const account = await createRecord(ctx.sourceOrg, 'Account', {
            Name: accountName,
            NumberOfEmployees: 42,
            Description: 'Exported through SQLite'
        });
        const task = await createRecord(ctx.sourceOrg, 'Task', {
            Subject: 'Sqlite Roundtrip',
            WhatId: account.id,
            ActivityDate: '2030-04-01',
            CallDurationInSeconds: 90,
            IsReminderSet: true,
            ReminderDateTime: '2030-04-01T09:00:00.000+0000',
            IsRecurrence: false
        });

        await ctx.runMigration({
            sourceOrg: ctx.sourceOrg.alias,
            targetSqlite: 'test-output.db',
            recordIds: [task.id],
            matchers: defaultMatchers
        });

        // SQLite has no boolean type, so check how the values landed in the file
        const exportedTask = queryExportedRecords('./test-output.db', 'Task')
            .find(row => row.Id === task.id);
        expect(exportedTask).toBeDefined();
        expect(exportedTask.Subject).toBe('Sqlite Roundtrip');
        expect(exportedTask.ActivityDate).toBe('2030-04-01');
        expect(exportedTask.CallDurationInSeconds).toBe(90);
        expect(exportedTask.IsReminderSet).toBe(1);
        expect(exportedTask.IsRecurrence).toBe(0);

        const exportedAccount = queryExportedRecords('./test-output.db', 'Account')
            .find(row => row.Id === account.id);
        expect(exportedAccount).toBeDefined();
        expect(exportedAccount.NumberOfEmployees).toBe(42);
        expect(exportedAccount.Description).toBe('Exported through SQLite');

        const { parsedOutput } = await ctx.runMigration({
            sourceSqlite: 'test-output.db',
            targetOrg: ctx.targetOrg.alias,
            recordIds: [task.id],
            matchers: defaultMatchers
        });

        // and that the target org got the original types back, not stringified ones
        const newAccountId = assertRecordMigrated(parsedOutput, account.id);
        const newAccount = await retrieveRecord(ctx.targetOrg, 'Account', newAccountId);
        expect(newAccount.Name).toBe(accountName);
        expect(newAccount.NumberOfEmployees).toBe(42);
        expect(newAccount.Description).toBe('Exported through SQLite');

        const newTask = await retrieveRecord(ctx.targetOrg, 'Task', assertRecordMigrated(parsedOutput, task.id));
        expect(newTask.Subject).toBe('Sqlite Roundtrip');
        expect(newTask.WhatId).toBe(newAccountId);
        expect(newTask.ActivityDate).toBe('2030-04-01');
        expect(newTask.CallDurationInSeconds).toBe(90);
        expect(newTask.IsReminderSet).toBe(true);
        expect(newTask.IsRecurrence).toBe(false);
    }),

    scenario('exporting to an existing SQLite database merges the runs', async (ctx: E2EContext) => {
        const custObjC = await createRecord(ctx.sourceOrg, 'Custom_Object_C__c', {});
        const custObjB = await createRecord(ctx.sourceOrg, 'Custom_Object_B__c', { Lookup_to_C__c: custObjC.id });
        const accountName = `Sqlite Merge ${Date.now()}`;
        const account = await createRecord(ctx.sourceOrg, 'Account', { Name: accountName, NumberOfEmployees: 10 });

        const exportConfig = (recordIds: string[]) => ({
            sourceOrg: ctx.sourceOrg.alias,
            targetSqlite: 'test-output.db',
            recordIds,
            matchers: defaultMatchers
        });

        await ctx.runMigration(exportConfig([custObjB.id]));
        expect(queryExportedRecords('./test-output.db', 'Custom_Object_B__c')).toHaveLength(1);

        // a second run exporting a different record, of a type the database does not have yet
        await ctx.runMigration(exportConfig([account.id]));

        // the first run's records are still there...
        const exportedB = queryExportedRecords('./test-output.db', 'Custom_Object_B__c');
        expect(exportedB).toHaveLength(1);
        expect(exportedB[0].Id).toBe(custObjB.id);
        expect(exportedB[0].Lookup_to_C__c).toBe(custObjC.id);
        expect(queryExportedRecords('./test-output.db', 'Custom_Object_C__c')).toHaveLength(1);

        // ...alongside the second run's
        const exportedAccount = queryExportedRecords('./test-output.db', 'Account')
            .find(row => row.Id === account.id);
        expect(exportedAccount).toBeDefined();
        expect(exportedAccount.Name).toBe(accountName);
        expect(exportedAccount.NumberOfEmployees).toBe(10);

        // exporting a record the database already holds replaces it with its current version
        const renamedAccountName = `${accountName} Renamed`;
        await ctx.sourceOrg.update('Account', { Id: account.id, Name: renamedAccountName, NumberOfEmployees: 20 });

        await ctx.runMigration(exportConfig([account.id]));

        const reExportedAccounts = queryExportedRecords('./test-output.db', 'Account')
            .filter(row => row.Id === account.id);
        expect(reExportedAccounts).toHaveLength(1);
        expect(reExportedAccounts[0].Name).toBe(renamedAccountName);
        expect(reExportedAccounts[0].NumberOfEmployees).toBe(20);
        expect(queryExportedRecords('./test-output.db', 'Custom_Object_B__c')).toHaveLength(1);

        // and the merged database is still a valid migration source
        const { parsedOutput } = await ctx.runMigration({
            sourceSqlite: 'test-output.db',
            targetOrg: ctx.targetOrg.alias,
            recordIds: [account.id, custObjB.id],
            matchers: defaultMatchers
        });

        const newAccount = await retrieveRecord(ctx.targetOrg, 'Account', assertRecordMigrated(parsedOutput, account.id));
        expect(newAccount.Name).toBe(renamedAccountName);
        expect(newAccount.NumberOfEmployees).toBe(20);

        const newCustObjB = await retrieveRecord(ctx.targetOrg, 'Custom_Object_B__c', assertRecordMigrated(parsedOutput, custObjB.id));
        expect(newCustObjB.Lookup_to_C__c).toBe(assertRecordMigrated(parsedOutput, custObjC.id));
    }),

    scenario('full auto mode - save and exit', async (ctx: E2EContext) => {
        const { account, contract, contract2 } = await createFullAutoTestRecords(ctx.sourceOrg);

        const config = createBasicConfig(ctx, [contract.id, contract2.id], {
            fullAuto: {
                enabled: true,
                unhandledErrorBehavior: 'saveAndExit'
            }
        });

        const { parsedOutput } = await ctx.runMigration(config, []); // no input needed for full auto mode

        assertRecordMigrated(parsedOutput, account.id);

        expect(parsedOutput.allMigratedRecords).not.toHaveProperty(contract.id);
        expect(parsedOutput.allMigratedRecords).not.toHaveProperty(contract2.id);
    }),

    scenario('full auto mode - skip', async (ctx: E2EContext) => {
        const { account, contract, contract2 } = await createFullAutoTestRecords(ctx.sourceOrg);

        const config = createBasicConfig(ctx, [contract.id, contract2.id], {
            fullAuto: {
                enabled: true,
                unhandledErrorBehavior: 'skip'
            }
        });

        const { parsedOutput } = await ctx.runMigration(config, []); // no input needed for full auto mode

        assertRecordMigrated(parsedOutput, account.id);

        assertRecordSkipped(parsedOutput, contract.id);
        assertRecordMigrated(parsedOutput, contract2.id);
    }),

    scenario('skip confirmation only - an unhandled error still goes to the user', async (ctx: E2EContext) => {
        const { account, contract, contract2 } = await createFullAutoTestRecords(ctx.sourceOrg);

        const config = createBasicConfig(ctx, [contract.id, contract2.id], {
            fullAuto: {
                skipConfirmation: true
            }
        });

        // The single queued input answers the error prompt. Had the run asked to
        // confirm, it would have eaten the 's' and aborted instead.
        const { parsedOutput, capturedOutput } = await ctx.runMigration(config, ['s']);

        expect(capturedOutput.some(event => event.type === 'confirm_migration')).toBe(false);
        expect(capturedOutput.some(event => event.type === 'insert_error')).toBe(true);

        assertRecordMigrated(parsedOutput, account.id);
        assertRecordSkipped(parsedOutput, contract.id);
        assertRecordMigrated(parsedOutput, contract2.id);
    }),

    scenario('anonymize email fields', async (ctx: E2EContext) => {
        const uniqueEmail = `test+${Date.now()}@example.com`;
        const contact = await createRecord(ctx.sourceOrg, 'Contact', { FirstName: 'John', LastName: 'Doe', Email: uniqueEmail });

        const config = createBasicConfig(ctx, [contact.id], {
            anonymization: {
                emailFields: {
                    mode: 'obfuscate'
                }
            }
        });

        const { parsedOutput } = await ctx.runMigration(config);

        const newContactId = assertRecordMigrated(parsedOutput, contact.id);

        const newContact = await retrieveRecord(ctx.targetOrg, 'Contact', newContactId);
        expect(newContact.Email).not.toBe(uniqueEmail);
        expect(newContact.Email).toContain('@');
    }),

    scenario('anonymize email fields when exporting', async (ctx: E2EContext) => {
        const uniqueEmail = `test+${Date.now()}@example.com`;
        const contact = await createRecord(ctx.sourceOrg, 'Contact', { FirstName: 'John', LastName: 'Doe', Email: uniqueEmail });

        await ctx.runMigration({
            sourceOrg: ctx.sourceOrg.alias,
            targetSqlite: 'test-output.db',
            recordIds: [contact.id],
            matchers: defaultMatchers,
            anonymization: {
                emailFields: {
                    mode: 'obfuscate'
                }
            }
        });

        // the export holds the whole fetched record, so anonymization has to cover
        // it just as it covers the records an org migration inserts
        const exportedContact = queryExportedRecords('./test-output.db', 'Contact')
            .find(row => row.Id === contact.id);
        expect(exportedContact).toBeDefined();
        expect(exportedContact.Email).not.toBe(uniqueEmail);
        expect(exportedContact.Email).toContain('@');
    }),

    scenario('report the path each record was retrieved through', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');

        const contact = await createRecord(ctx.sourceOrg, 'Contact', {
            FirstName: 'John',
            LastName: 'Doe'
        });

        const contact2 = await createRecord(ctx.sourceOrg, 'Contact', {
            FirstName: 'Jane',
            LastName: 'Doe',
            AccountId: account.id,
            ReportsToId: contact.id
        });

        const caseRecord = await createRecord(ctx.sourceOrg, 'Case', {
            Subject: 'Test Case',
            ContactId: contact.id
        });

        const config = createBasicConfig(ctx, [account.id], {
            relationships: {
                "Account": [
                    {
                        "name": "Contacts"
                    }
                ],
                "Contact": [
                    {
                        "name": "Cases"
                    }
                ]
            }
        });

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config, confirmMigration((recordCounts) => {
            expect(recordCounts.Account).toBe(1);
            expect(recordCounts.Contact).toBe(2);
            expect(recordCounts.Case).toBe(1);
        }));

        // the case is three hops from the requested account - a child relationship,
        // a lookup, another child relationship - and its path names every one
        const retrieved = capturedOutput.find(event => event.type === 'retrieved_records');
        expect(retrieved).toBeDefined();
        const byId = new Map<string, RetrievedRecord>(retrieved!.data.records.map((record: RetrievedRecord) => [record.id, record]));
        const path = (id: string) => tracePath(id, step => byId.get(step))
            .map(step => step.via ? `${edgeLabel(step.via)} -> ${step.id}` : step.id);
        expect(path(caseRecord.id)).toEqual([
            account.id,
            `Contacts[] -> ${contact2.id}`,
            `ReportsToId -> ${contact.id}`,
            `Cases[] -> ${caseRecord.id}`,
        ]);
        expect(byId.get(account.id)!.origin).toBeUndefined();

        // fetching hands over the same records as they arrive, each one after the
        // record its path goes through - so a path can be drawn the moment it lands
        const arrived = capturedOutput
            .filter(event => event.type === 'records_so_far' && event.data.record)
            .map(event => event.data.record as RetrievedRecord);
        expect(new Set(arrived.map(record => record.id))).toEqual(new Set(byId.keys()));
        arrived.forEach((record, i) => {
            if (record.origin) {
                expect(arrived.slice(0, i).map(earlier => earlier.id)).toContain(record.origin.from);
            }
        });

        // and the log line of the case's fetch names it too
        const caseFetch = capturedOutput.find(event => event.type === 'fetching_record' && event.data.recordId === caseRecord.id);
        expect(caseFetch!.data.path.map((step: PathStep) => step.id)).toEqual([account.id, contact2.id, contact.id, caseRecord.id]);

        assertRecordMigrated(parsedOutput, account.id);
        assertRecordMigrated(parsedOutput, contact.id);
        assertRecordMigrated(parsedOutput, contact2.id);
        assertRecordMigrated(parsedOutput, caseRecord.id);
    }),

    scenario('custom history file path', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Custom History Test Account');

        const customHistoryPath = './custom_history_test.json';
        const config = createBasicConfig(ctx, [account.id], {
            historyFilePath: customHistoryPath
        });

        const { parsedOutput } = await ctx.runMigration(config);

        // Verify record was migrated
        const newAccountId = assertRecordMigrated(parsedOutput, account.id);

        // Verify custom history file was created
        expect(fs.existsSync(customHistoryPath)).toBe(true);

        // Verify custom history file contains the mapping
        const historyContent = JSON.parse(fs.readFileSync(customHistoryPath, 'utf8'));
        expect(historyContent).toHaveProperty(account.id);
        expect(historyContent[account.id]).toBe(newAccountId);

        // Verify default history file was NOT created
        expect(fs.existsSync(`${ctx.targetOrg.alias}__history.json`)).toBe(false);
    }),

    scenario('custom history file path as directory', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Custom History Test Account');

        const customHistoryPath = './custom_history_test_dir';
        fs.mkdirSync(customHistoryPath, { recursive: true });
        const config = createBasicConfig(ctx, [account.id], {
            historyFilePath: customHistoryPath
        });

        const { parsedOutput } = await ctx.runMigration(config);

        // Verify record was migrated
        const newAccountId = assertRecordMigrated(parsedOutput, account.id);

        // Verify custom history file was created
        expect(fs.existsSync(`${customHistoryPath}/${ctx.targetOrg.alias}__history.json`)).toBe(true);

        // Verify custom history file contains the mapping
        const historyContent = JSON.parse(fs.readFileSync(`${customHistoryPath}/${ctx.targetOrg.alias}__history.json`, 'utf8'));
        expect(historyContent).toHaveProperty(account.id);
        expect(historyContent[account.id]).toBe(newAccountId);

        // Verify default history file was NOT created
        expect(fs.existsSync(`${ctx.targetOrg.alias}__history.json`)).toBe(false);
    }),

    scenario('custom history file path in a directory that does not exist', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Custom History Test Account');

        // Nothing creates this directory, and the trailing '/' has to name a
        // directory on every platform - on Windows path.sep is '\', so reading it
        // as a file name would write a file called `nested` instead.
        const customHistoryPath = './custom_history_test_dir/nested/';
        expect(fs.existsSync(customHistoryPath)).toBe(false);
        const config = createBasicConfig(ctx, [account.id], {
            historyFilePath: customHistoryPath
        });

        const { parsedOutput } = await ctx.runMigration(config);

        const newAccountId = assertRecordMigrated(parsedOutput, account.id);

        const historyFile = `${customHistoryPath}${ctx.targetOrg.alias}__history.json`;
        expect(fs.existsSync(historyFile)).toBe(true);
        const historyContent = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
        expect(historyContent[account.id]).toBe(newAccountId);

        expect(fs.existsSync(`${ctx.targetOrg.alias}__history.json`)).toBe(false);
    }),

    scenario('solver with additional info from error', async (ctx: E2EContext) => {
        const recordTypes = await ctx.sourceOrg.findIds('RecordType', {
            SobjectType: 'Custom_Object_E__c',
            DeveloperName: 'Enhanced'
        });
        expect(recordTypes.length).toBe(1);
        const custObjE = await createRecord(ctx.sourceOrg, 'Custom_Object_E__c', { RecordTypeId: recordTypes[0].Id, Some_picklist__c: 'Enhanced value' });

        const config = createBasicConfig(ctx, [custObjE.id], {
            solvers: [
                {
                    action: 'fix',
                    message: 'Record Type ID: this ID value isn\'t valid for the user',
                    changeFields: [
                        {
                            field: 'RecordTypeId',
                            value: null
                        }
                    ]
                },
                {
                    action: 'extract_column',
                    message: 'bad value for restricted picklist field: [\\w ]+',
                    fromFields: true,
                    replaceWith: 'Normal value'
                }
            ]
        });

        const { parsedOutput } = await ctx.runMigration(config);

        const newCustObjEId = assertRecordMigrated(parsedOutput, custObjE.id);
        const newCustObjE = await retrieveRecord(ctx.targetOrg, 'Custom_Object_E__c', newCustObjEId);
        expect(newCustObjE.Some_picklist__c).toBe('Normal value');
    }),

    scenario('bulk update records', async (ctx: E2EContext) => {
        const recordsToCreate = [];
        for (let i = 0; i < 211; i++) {
            recordsToCreate.push({ Name: `ext-${Math.random()}` });
        }

        const allCreateResults = await ctx.sourceOrg.createAll('Custom_Object_D__c', recordsToCreate);
        expect(allCreateResults).toHaveLength(211);

        // Prepare updates for all created records
        const recordsToUpdate = [];
        const recordIds: string[] = [];
        for (const result of allCreateResults) {
            expect(result.id).toBeDefined();
            recordIds.push(result.id);
            recordsToUpdate.push({
                Id: result.id,
                Fussy_Field_1__c: 'blocked',
                Fussy_Field_2__c: 'blocked'
            });
        }

        await ctx.sourceOrg.updateAll('Custom_Object_D__c', recordsToUpdate);

        const config = createBasicConfig(ctx, recordIds, {
            solvers: [extractFussyColumnSolver('asdf', { hideError: true })]
        });

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config);
        for (const recordId of recordIds) {
            const newRecordId = assertRecordMigrated(parsedOutput, recordId);
            // check if the record was updated
            const record = await retrieveRecord(ctx.targetOrg, 'Custom_Object_D__c', newRecordId);
            expect(record.Fussy_Field_1__c).toBe('blocked');
            expect(record.Fussy_Field_2__c).toBe('blocked');
        }
        expect(capturedOutput.filter(e => e.type === 'updating_record')).toHaveLength(2);
    }),

    scenario('apex scripts run in the target org around the migration', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg);
        const names = {
            beforeFirst: `apex-before-1-${Math.random()}`,
            beforeSecond: `apex-before-2-${Math.random()}`,
            after: `apex-after-${Math.random()}`
        };

        const config = createBasicConfig(ctx, [account.id], {
            apex: {
                beforeMigration: [
                    writeApexScript('before1', [insertAccount(names.beforeFirst)]),
                    writeApexScript('before2', [insertAccount(names.beforeSecond)])
                ],
                afterMigration: [writeApexScript('after', [insertAccount(names.after)])]
            }
        });

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config);

        assertRecordMigrated(parsedOutput, account.id);
        for (const name of Object.values(names)) {
            expect(await ctx.targetOrg.findIds('Account', { Name: name })).toHaveLength(1);
            // the scripts belong to the target org only - nothing runs in the source
            expect(await ctx.sourceOrg.findIds('Account', { Name: name })).toHaveLength(0);
        }

        // Every script ran, in the order it was configured in, and each phase on its
        // own side of the inserts.
        const scriptPaths = capturedOutput
            .filter(event => event.type === 'running_apex_script')
            .map(event => event.data.filePath);
        expect(scriptPaths).toEqual([
            ...config.apex.beforeMigration,
            ...config.apex.afterMigration
        ]);
        const types = capturedOutput.map(event => event.type);
        const beforeScriptsEnd = types.indexOf('running_apex_script', types.indexOf('running_apex_script') + 1);
        const afterScriptStart = types.lastIndexOf('running_apex_script');
        expect(beforeScriptsEnd).toBeLessThan(types.indexOf('saving_records'));
        expect(afterScriptStart).toBeGreaterThan(types.lastIndexOf('saving_records'));
        expect(capturedOutput.filter(event => event.type === 'apex_script_done')).toHaveLength(3);
        expect(capturedOutput.filter(event => event.type === 'apex_script_failed')).toHaveLength(0);
    }),

    scenario('apex scripts do not run when the migration is not confirmed', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg);
        const beforeName = `apex-before-${Math.random()}`;

        const config = createBasicConfig(ctx, [account.id], {
            apex: {
                beforeMigration: [writeApexScript('before', [insertAccount(beforeName)])]
            }
        });

        const { capturedOutput } = await ctx.runMigration(config, ['n']);

        expect(capturedOutput.some(event => event.type === 'aborted')).toBe(true);
        expect(capturedOutput.some(event => event.type === 'running_apex_script')).toBe(false);
        expect(await ctx.targetOrg.findIds('Account', { Name: beforeName })).toHaveLength(0);
    }),

    scenario('apex scripts do not run when there is nothing left to migrate', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, `Cloud Kicks ${Math.random()}`);
        const names = { before: `apex-before-${Math.random()}`, after: `apex-after-${Math.random()}` };

        const config = createBasicConfig(ctx, [account.id], {
            apex: {
                beforeMigration: [writeApexScript('before', [insertAccount(names.before)])],
                afterMigration: [writeApexScript('after', [insertAccount(names.after)])]
            }
        });

        await ctx.runMigration(config, confirmMigration());

        // Everything the second run fetches is in history already, so it writes
        // nothing to the target org - and scripts that bracket a write have nothing
        // to bracket. The empty input queue fails the run on any prompt.
        const { capturedOutput } = await ctx.runMigration(config, []);

        expect(capturedOutput.some(event => event.type === 'nothing_to_migrate')).toBe(true);
        expect(capturedOutput.some(event => event.type === 'running_apex_script')).toBe(false);
        // one apiece from the first run, and nothing from the second
        for (const name of Object.values(names)) {
            expect(await ctx.targetOrg.findIds('Account', { Name: name })).toHaveLength(1);
        }
    }),

    scenario('apex scripts still close out a migration that is abandoned part way', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg, 'Cloud Kicks');
        const contract = await createActivatedContract(ctx.sourceOrg, account.id);
        const afterName = `apex-after-${Math.random()}`;

        const config = createBasicConfig(ctx, [contract.id], {
            apex: { afterMigration: [writeApexScript('after', [insertAccount(afterName)])] }
        });

        // 'h' quits at the contract's unhandled error, part way through the run.
        const { parsedOutput, capturedOutput } = await ctx.runMigration(config, ['y', 'h']);

        // The Account did land, so the run had committed to the target org - which
        // is what the after scripts have to close out, or automation a before script
        // switched off would stay off.
        assertRecordMigrated(parsedOutput, account.id);
        expect(capturedOutput.some(event => event.type === 'running_apex_script')).toBe(true);
        expect(await ctx.targetOrg.findIds('Account', { Name: afterName })).toHaveLength(1);
    }),

    scenario('apex scripts still close out a migration abandoned in the update pass', async (ctx: E2EContext) => {
        const custObjD = await createRecord(ctx.sourceOrg, 'Custom_Object_D__c', { Fussy_Field_1__c: 'fail', Fussy_Field_2__c: 'locked' });
        const afterName = `apex-after-${Math.random()}`;

        const config = createBasicConfig(ctx, [custObjD.id], {
            solvers: [fixAlwaysFailsSolver],
            apex: { afterMigration: [writeApexScript('after', [insertAccount(afterName)])] }
        });

        // 'h' quits at the update the org refuses, which is as much a way out of the
        // run as quitting at an insert - and the after scripts have to close it out
        // just the same.
        const { parsedOutput, capturedOutput } = await ctx.runMigration(config, ['y', 'h']);

        assertRecordMigrated(parsedOutput, custObjD.id);
        expect(capturedOutput.some(event => event.type === 'running_apex_script')).toBe(true);
        expect(await ctx.targetOrg.findIds('Account', { Name: afterName })).toHaveLength(1);
        // the report is written once, before the scripts that close the run out
        expect(capturedOutput.filter(event => event.type === 'finished')).toHaveLength(1);
    }),

    scenario('a failing apex script before the migration can be fixed and retried', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg);
        const beforeName = `apex-before-${Math.random()}`;
        const beforeScript = writeApexScript('before', [UNCOMPILABLE_APEX]);

        const config = createBasicConfig(ctx, [account.id], { apex: { beforeMigration: [beforeScript] } });

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config, (ioEvent, sendInput) => {
            if (ioEvent.type === 'confirm_migration') {
                sendInput('y');
            } else if (ioEvent.type === 'apex_script_error') {
                // fix the script, then retry it: the file is read again
                writeApexScript('before', [insertAccount(beforeName)]);
                sendInput('r');
            }
        });

        assertRecordMigrated(parsedOutput, account.id);
        expect(capturedOutput.filter(event => event.type === 'apex_script_error')).toHaveLength(1);
        expect(capturedOutput.filter(event => event.type === 'running_apex_script')).toHaveLength(2);
        expect(await ctx.targetOrg.findIds('Account', { Name: beforeName })).toHaveLength(1);
    }),

    scenario('a failing apex script before the migration can be skipped', async (ctx: E2EContext) => {
        const account = await createAccount(ctx.sourceOrg);
        const afterName = `apex-after-${Math.random()}`;

        const config = createBasicConfig(ctx, [account.id], {
            apex: {
                beforeMigration: [writeApexScript('before', [UNCOMPILABLE_APEX])],
                afterMigration: [writeApexScript('after', [insertAccount(afterName)])]
            }
        });

        const { parsedOutput, capturedOutput } = await ctx.runMigration(config, ['y', 's']);

        assertRecordMigrated(parsedOutput, account.id);
        expect(capturedOutput.some(event => event.type === 'apex_script_skipped')).toBe(true);
        // the run went on to write records, so the after scripts close it out
        expect(await ctx.targetOrg.findIds('Account', { Name: afterName })).toHaveLength(1);
    }),

    scenario('aborting at a failing first apex script leaves the target org untouched', async (ctx: E2EContext) => {
        const accountName = `Account-${Math.random()}`;
        const account = await createAccount(ctx.sourceOrg, accountName);
        const afterName = `apex-after-${Math.random()}`;

        const config = createBasicConfig(ctx, [account.id], {
            apex: {
                beforeMigration: [writeApexScript('before', [UNCOMPILABLE_APEX])],
                afterMigration: [writeApexScript('after', [insertAccount(afterName)])]
            }
        });

        const { capturedOutput } = await ctx.runMigration(config, ['y', 'a']);

        expect(capturedOutput.some(event => event.type === 'aborted')).toBe(true);
        expect(capturedOutput.some(event => event.type === 'saving_records')).toBe(false);
        expect(await ctx.targetOrg.findIds('Account', { Name: accountName })).toHaveLength(0);
        // the failed script was rolled back, so there is nothing for the after scripts to undo
        expect(await ctx.targetOrg.findIds('Account', { Name: afterName })).toHaveLength(0);
    }),

    scenario('aborting at a failing apex script can run the after scripts to undo the before scripts that ran', async (ctx: E2EContext) => {
        const accountName = `Account-${Math.random()}`;
        const account = await createAccount(ctx.sourceOrg, accountName);
        const names = { before: `apex-before-${Math.random()}`, after: `apex-after-${Math.random()}` };

        const config = createBasicConfig(ctx, [account.id], {
            apex: {
                beforeMigration: [
                    writeApexScript('before1', [insertAccount(names.before)]),
                    writeApexScript('before2', [UNCOMPILABLE_APEX])
                ],
                afterMigration: [writeApexScript('after', [insertAccount(names.after)])]
            }
        });

        const { capturedOutput } = await ctx.runMigration(config, ['y', 'ar']);

        // the prompt names the before script that ran, which is what the user decides on
        const prompt = capturedOutput.find(event => event.type === 'apex_script_error');
        expect(prompt?.data.ranScripts).toEqual([config.apex.beforeMigration[0]]);
        expect(prompt?.data.hasAfterScripts).toBe(true);
        expect(capturedOutput.some(event => event.type === 'aborted')).toBe(true);
        expect(await ctx.targetOrg.findIds('Account', { Name: accountName })).toHaveLength(0);
        expect(await ctx.targetOrg.findIds('Account', { Name: names.before })).toHaveLength(1);
        expect(await ctx.targetOrg.findIds('Account', { Name: names.after })).toHaveLength(1);
    }),

    scenario('aborting at a failing apex script can leave the after scripts out even once a before script ran', async (ctx: E2EContext) => {
        const accountName = `Account-${Math.random()}`;
        const account = await createAccount(ctx.sourceOrg, accountName);
        const names = { before: `apex-before-${Math.random()}`, after: `apex-after-${Math.random()}` };

        const config = createBasicConfig(ctx, [account.id], {
            apex: {
                beforeMigration: [
                    writeApexScript('before1', [insertAccount(names.before)]),
                    writeApexScript('before2', [UNCOMPILABLE_APEX])
                ],
                afterMigration: [writeApexScript('after', [insertAccount(names.after)])]
            }
        });

        const { capturedOutput } = await ctx.runMigration(config, ['y', 'a']);

        expect(capturedOutput.some(event => event.type === 'aborted')).toBe(true);
        expect(await ctx.targetOrg.findIds('Account', { Name: accountName })).toHaveLength(0);
        expect(await ctx.targetOrg.findIds('Account', { Name: names.before })).toHaveLength(1);
        expect(await ctx.targetOrg.findIds('Account', { Name: names.after })).toHaveLength(0);
    }),

    scenario('aborting and running the after scripts is not an answer without after scripts', async (ctx: E2EContext) => {
        const accountName = `Account-${Math.random()}`;
        const account = await createAccount(ctx.sourceOrg, accountName);

        const config = createBasicConfig(ctx, [account.id], {
            apex: { beforeMigration: [writeApexScript('before', [UNCOMPILABLE_APEX])] }
        });

        // 'ar' is refused and the question asked again, which 'a' then answers
        const { capturedOutput } = await ctx.runMigration(config, ['y', 'ar', 'a']);

        expect(capturedOutput.filter(event => event.type === 'apex_script_error')).toHaveLength(2);
        expect(capturedOutput.some(event => event.type === 'invalid_input' && event.data.input === 'ar')).toBe(true);
        expect(capturedOutput.some(event => event.type === 'aborted')).toBe(true);
        expect(await ctx.targetOrg.findIds('Account', { Name: accountName })).toHaveLength(0);
    })
];
