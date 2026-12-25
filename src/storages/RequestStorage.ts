import {
    Field,
    MerkleTree,
    MerkleWitness,
    Poseidon,
    PublicKey,
    Struct,
} from 'o1js';
import { requireState } from '../libs/account.js';
import {
    ChunkHashes,
    EncryptedTotal,
    MAX_CHUNKS,
    PackedValues,
} from '../libs/vector.js';

export {
    Tally,
    CommitteeRoots,
    RequestRecord,
    RequestWitness,
    EmptyRequestTree,
    RequestStorage,
    DecryptionResult,
};

/**
 * Encrypted vector to decrypt. The requester contract stores its hash in its
 * own state, only when it is final: anyone can open the request.
 */
class Tally extends Struct({
    // Index of the key in the committee
    key: Field,
    // Number of chunks, from 1 to MAX_CHUNKS
    chunks: Field,
    // Hashes of all chunks of both parts
    encryptedR: Field,
    encryptedM: Field,
}) {
    static from(key: number | Field, total: EncryptedTotal): Tally {
        return new Tally({
            key: Field(key),
            chunks: Field(total.chunks),
            encryptedR: total.hashesOfR.hash(),
            encryptedM: total.hashesOfM.hash(),
        });
    }

    /**
     * @param account Request contract that has to decrypt it
     */
    hash(account: PublicKey): Field {
        return Poseidon.hashWithPrefix('dkg-tally', [
            ...account.toFields(),
            ...Tally.toFields(this),
        ]);
    }
}

class CommitteeRoots extends Struct({
    batchesRoot: Field,
    reservationsRoot: Field,
}) {}

/**
 * A finished request, stored at the index of its key
 */
class RequestRecord extends Struct({
    request: Field,
    tally: Field,
    // Hash of all chunks of the result, zero if the request expired
    result: Field,
}) {
    hash(): Field {
        return Poseidon.hashWithPrefix(
            'dkg-request',
            RequestRecord.toFields(this)
        );
    }
}

/**
 * Enough for all keys of a committee: 7 * 2^20
 */
const REQUEST_TREE_HEIGHT = 24;

class RequestWitness extends MerkleWitness(REQUEST_TREE_HEIGHT) {}

const EmptyRequestTree = () => new MerkleTree(REQUEST_TREE_HEIGHT);

/**
 * Position of the records' root in the state of a request contract
 */
const RECORDS_ROOT_INDEX = 6;

/**
 * Off-chain copy of a request contract's records, built from its events
 */
class RequestStorage {
    private tree = EmptyRequestTree();
    private records = new Map<string, RequestRecord>();

    get root(): Field {
        return this.tree.getRoot();
    }

    getWitness(key: number | bigint | Field): RequestWitness {
        return new RequestWitness(this.tree.getWitness(Field(key).toBigInt()));
    }

    add(key: number | bigint | Field, record: RequestRecord) {
        this.tree.setLeaf(Field(key).toBigInt(), record.hash());
        this.records.set(Field(key).toString(), record);
    }

    getResult(
        key: number | bigint | Field,
        values: PackedValues,
        chunks: number
    ): DecryptionResult {
        let record = this.records.get(Field(key).toString());
        if (!record) throw new Error('Request is not finished!');
        return new DecryptionResult({
            recordsRoot: this.root,
            record,
            witness: this.getWitness(key),
            values: DecryptionResult.hashValues(values, chunks),
        });
    }
}

/**
 * Result of a request, for other contracts
 */
class DecryptionResult extends Struct({
    recordsRoot: Field,
    record: RequestRecord,
    witness: RequestWitness,
    // Hashes of all chunks of the values
    values: ChunkHashes,
}) {
    static hashValues(values: PackedValues, chunks: number): ChunkHashes {
        return values.hashChunks(
            [...Array(MAX_CHUNKS).keys()].map((i) => Field(i).lessThan(chunks))
        );
    }

    /**
     * Must be called from a contract's method. It fails if another request of
     * the account finishes before the transaction is included.
     * @param account Trusted address of the request contract
     * @param tally Tally that was provided to it
     * @returns Hashes of the result's chunks, see PackedValues
     */
    verify(account: PublicKey, tally: Tally): ChunkHashes {
        requireState(account, { [RECORDS_ROOT_INDEX]: this.recordsRoot });
        this.witness.calculateIndex().assertEquals(tally.key);
        this.witness
            .calculateRoot(this.record.hash())
            .assertEquals(this.recordsRoot, 'Incorrect record');
        this.record.tally.assertEquals(tally.hash(account), 'Incorrect tally');
        this.record.result.assertNotEquals(0, 'Request has expired');
        this.values.hash().assertEquals(this.record.result, 'Incorrect values');
        return this.values;
    }
}
