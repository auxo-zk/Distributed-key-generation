import { Field, PrivateKey } from 'o1js';
import {
    BatchTask,
    EncryptedTotal,
    Member,
    RequestTask,
    getCountedDealings,
} from '../../index.js';
import { TestCommittee } from './committee.js';
import { TestRequest, TestRequestRegistry } from './request.js';

export { createMember, createBatchTask, createRequestTask, transfer };

function createMember(
    registry: TestRequestRegistry,
    position: number,
    key = new PrivateKey(registry.committee.secretKeys[position])
): Member {
    return new Member(key, {
        committees: registry.committee.registry.contract.address,
        requests: registry.contract.address,
    });
}

/**
 * What a server sends to members for an open batch
 */
function createBatchTask({ contract, committee, registry }: TestCommittee) {
    return new BatchTask(
        contract.address,
        committee,
        registry.storage.getAccountWitness(contract.address)
    );
}

/**
 * What a server sends to a member for an open request
 * @param session Session of the key's batch
 * @param actions Actions of the key's batch
 */
function createRequestTask(
    { contract, registry, keys, committee: { committee } }: TestRequest,
    member: number,
    total: EncryptedTotal,
    session: Field,
    actions: Field[][]
) {
    return new RequestTask({
        address: contract.address,
        witness: registry.storage.getAccountWitness(contract.address),
        committee,
        dealings: getCountedDealings({ session, committee }, actions),
        keyWitness: keys.getKeyWitness(
            Number(contract.tally.get().key),
            member + 1
        ),
        points: total.R,
    });
}

/**
 * Data always moves as text between a server and members
 */
const transfer = <T>(data: { toJSON: () => T }): T =>
    JSON.parse(JSON.stringify(data));
