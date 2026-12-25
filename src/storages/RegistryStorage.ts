import { Field, MerkleWitness, Poseidon, PublicKey, Struct } from 'o1js';
import { MerkleStorage } from '@auxo-dev/auxo-libs';
import { requireState } from '../libs/account.js';
import { ReservedKey, STATE_INDEX } from './CommitteeStorage.js';
import { RECORD_TREE_HEIGHT } from './SharedStorage.js';

export {
    CommitteeWitness,
    CommitteeRecord,
    ROOT_INDEX,
    requireRegistered,
    KeyReference,
    RegistryStorage,
};

class CommitteeWitness extends MerkleWitness(RECORD_TREE_HEIGHT) {}

class CommitteeRecord extends Struct({ index: Field, address: PublicKey }) {
    static calculateLeaf(address: PublicKey): Field {
        return Poseidon.hashWithPrefix(
            'dkg-committee-contract',
            address.toFields()
        );
    }
}

/**
 * Position of the root in the state of a registry
 */
const ROOT_INDEX = 0;

/**
 * Require from a contract's method that a committee is registered
 * @param registry Trusted address of the registry
 */
function requireRegistered(
    registry: PublicKey,
    root: Field,
    committee: PublicKey,
    witness: CommitteeWitness
) {
    requireState(registry, { [ROOT_INDEX]: root });
    witness
        .calculateRoot(CommitteeRecord.calculateLeaf(committee))
        .assertEquals(root, 'Committee is not registered');
}

/**
 * Everything a contract needs to use a public key: the committee is
 * registered, it has generated the key, and the key is reserved
 */
class KeyReference extends Struct({
    registryRoot: Field,
    committee: PublicKey,
    committeeWitness: CommitteeWitness,
    batchesRoot: Field,
    reservationsRoot: Field,
    key: ReservedKey,
}) {
    /**
     * Must be called from a contract's method. Roots are read from the current
     * state of both accounts, so it fails if they change before the
     * transaction is included.
     * @param registry Trusted address of the registry
     * @param customer Contract that the key must be reserved for
     * @returns Index of the key in the committee. The public key and the
     * batch record in `key` can be used after this verification
     */
    verify(registry: PublicKey, customer: PublicKey): Field {
        requireRegistered(
            registry,
            this.registryRoot,
            this.committee,
            this.committeeWitness
        );
        requireState(this.committee, {
            [STATE_INDEX.BATCHES_ROOT]: this.batchesRoot,
            [STATE_INDEX.RESERVATIONS_ROOT]: this.reservationsRoot,
        });
        return this.key.verify(this, customer);
    }
}

/**
 * Off-chain copy of the registry's records, built from its events
 */
class RegistryStorage extends MerkleStorage<
    PublicKey,
    [typeof CommitteeWitness]
> {
    /**
     * @param hashAddress Record of an account, a committee by default
     */
    constructor(private hashAddress = CommitteeRecord.calculateLeaf) {
        super(CommitteeWitness);
    }

    calculateLeaf(address: PublicKey): Field {
        return this.hashAddress(address);
    }

    getAccountWitness(address: PublicKey): CommitteeWitness {
        let entry = this.entries().find((e) =>
            e.record?.equals(address).toBoolean()
        );
        if (!entry) throw new Error('Account is not registered!');
        return this.getWitness(entry.index[0]);
    }

    /**
     * Witness of the next account
     */
    getNextWitness(): CommitteeWitness {
        return this.getWitness(this.getNextIndex());
    }
}
