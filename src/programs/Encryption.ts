import {
    Field,
    Gadgets,
    Group,
    Poseidon,
    Provable,
    PublicKey,
    Scalar,
    SelfProof,
    Struct,
    ZkProgram,
} from 'o1js';
import { Utils } from '@auxo-dev/auxo-libs';
import { GROUP_SIZE, MAX_GROUPS, range, sum } from '../libs/vector.js';

export {
    ENTRIES_PER_BATCH,
    MAX_ENTRY_SUM,
    Collection,
    Entry,
    EntryLimits,
    Submission,
    EncryptionInput,
    EncryptionProgram,
    EncryptionProof,
    BatchInput,
    EncryptionBatchProgram,
    EncryptionBatchProof,
    EncryptionBatch,
    Encryption,
    proveEncryption,
    proveBatch,
};

/**
 * Entries in one transaction, limited by 1024 fields of actions and events.
 * It leaves 33 fields for other contracts in the same transaction.
 */
const ENTRIES_PER_BATCH = 15;

/**
 * The values of an entry add up to less than 2^40, so the total of 2^23
 * entries is still less than 2^63
 */
const SUM_BITS = 40;
const MAX_ENTRY_SUM = (1n << BigInt(SUM_BITS)) - 1n;

const GroupPoints = Provable.Array(Group, GROUP_SIZE);

/**
 * What a requester collects: encrypted vectors for one key.
 * Each key is only used once, so this never repeats.
 */
class Collection extends Struct({
    // Request contract that decrypts the total
    account: PublicKey,
    // Index of the key in the committee
    key: Field,
    publicKey: Group,
    // Number of groups in a vector, from 1 to MAX_GROUPS
    groups: Field,
}) {
    hash(): Field {
        return Poseidon.hashWithPrefix(
            'dkg-collection',
            Collection.toFields(this)
        );
    }
}

/**
 * One encrypted group of a vector: R = r * G and M = m * G + r * publicKey
 */
class Entry extends Struct({
    // Defined and checked by the use case, for example a hash of the user
    context: Field,
    group: Field,
    R: GroupPoints,
    M: GroupPoints,
}) {
    static empty(): Entry {
        let zeros = range(GROUP_SIZE).map(() => Group.zero);
        return new Entry({
            context: Field(0),
            group: Field(0),
            R: zeros,
            M: zeros,
        });
    }

    hashPoints(): Field {
        return Poseidon.hashWithPrefix(
            'dkg-entry-points',
            [...this.R, ...this.M].flatMap((e) => [e.x, e.y])
        );
    }
}

/**
 * Limits for the sum of the values in an entry, checked by the use case.
 * The sum is exact if they are equal.
 */
class EntryLimits extends Struct({ minimum: Field, maximum: Field }) {}

class EncryptionInput extends Struct({
    // Hash of the collection
    collection: Field,
    context: Field,
    group: Field,
    limits: EntryLimits,
    // Hash of the entry's points
    points: Field,
}) {
    static from(
        collection: Field,
        entry: Entry,
        limits: EntryLimits
    ): EncryptionInput {
        return new EncryptionInput({
            collection,
            context: entry.context,
            group: entry.group,
            limits,
            points: entry.hashPoints(),
        });
    }

    /**
     * Add this entry to a list of entries for the same collection
     */
    addTo(list: Field): Field {
        return Poseidon.hashWithPrefix('dkg-entry-list', [
            list,
            this.context,
            this.group,
            this.limits.minimum,
            this.limits.maximum,
            this.points,
        ]);
    }
}

/**
 * Prove that a group of values is encrypted correctly. This is the only
 * program that users need to compile.
 */
const EncryptionProgram = ZkProgram({
    name: 'dkg-encryption',
    publicInput: EncryptionInput,
    methods: {
        encrypt: {
            privateInputs: [
                Collection,
                Provable.Array(Field, GROUP_SIZE),
                Provable.Array(Scalar, GROUP_SIZE),
            ],
            /**
             * @param values Values of the group
             * @param randoms A different secret scalar for each value
             */
            async method(
                input: EncryptionInput,
                collection: Collection,
                values: Field[],
                randoms: Scalar[]
            ) {
                collection
                    .hash()
                    .assertEquals(input.collection, 'Incorrect collection');
                // Points can not be multiplied if they are zero
                collection.publicKey
                    .isZero()
                    .assertFalse('Incorrect public key');
                collection.groups.assertLessThanOrEqual(
                    Field(MAX_GROUPS),
                    'Incorrect number of groups'
                );
                input.group.assertLessThan(
                    collection.groups,
                    'Incorrect group'
                );

                // No sum below can wrap around, because all values are small
                values.forEach((e) => Gadgets.rangeCheck64(e));
                let { minimum, maximum } = input.limits;
                maximum.assertLessThanOrEqual(
                    Field(MAX_ENTRY_SUM),
                    'Maximum is too large'
                );
                minimum.assertLessThanOrEqual(maximum, 'Incorrect limits');
                let total = sum(values);
                total.assertGreaterThanOrEqual(minimum, 'Sum is too small');
                total.assertLessThanOrEqual(maximum, 'Sum is too large');

                let R = randoms.map((e) => Group.generator.scale(e));
                let M = values.map((e, i) =>
                    Group.generator
                        .scale(e)
                        .add(collection.publicKey.scale(randoms[i]))
                );
                // Only happens without randomness, and sums rely on it
                [...R, ...M].forEach((e) =>
                    e.isZero().assertFalse('Points can not be zero')
                );
                new Entry({
                    context: input.context,
                    group: input.group,
                    R,
                    M,
                })
                    .hashPoints()
                    .assertEquals(input.points, 'Incorrect encryption');
            },
        },
    },
});

class EncryptionProof extends ZkProgram.Proof(EncryptionProgram) {}

class BatchInput extends Struct({
    collection: Field,
    // Hash of the entries before this proof
    list: Field,
}) {}

/**
 * Combine encryption proofs, so one transaction can include many entries.
 * Proofs of parts can be generated in parallel and merged.
 */
const EncryptionBatchProgram = ZkProgram({
    name: 'dkg-encryption-batch',
    publicInput: BatchInput,
    // Hash of the entries after this proof
    publicOutput: Field,
    methods: {
        one: {
            privateInputs: [EncryptionProof],
            async method(input: BatchInput, proof: EncryptionProof) {
                return { publicOutput: addProof(input, input.list, proof) };
            },
        },
        two: {
            privateInputs: [EncryptionProof, EncryptionProof],
            async method(
                input: BatchInput,
                first: EncryptionProof,
                second: EncryptionProof
            ) {
                let list = addProof(input, input.list, first);
                return { publicOutput: addProof(input, list, second) };
            },
        },
        merge: {
            privateInputs: [SelfProof, SelfProof],
            async method(
                input: BatchInput,
                first: SelfProof<BatchInput, Field>,
                second: SelfProof<BatchInput, Field>
            ) {
                first.verify();
                second.verify();
                for (let { publicInput } of [first, second])
                    publicInput.collection.assertEquals(
                        input.collection,
                        'Incorrect collection'
                    );
                first.publicInput.list.assertEquals(
                    input.list,
                    'Incorrect order'
                );
                second.publicInput.list.assertEquals(
                    first.publicOutput,
                    'Incorrect order'
                );
                return { publicOutput: second.publicOutput };
            },
        },
    },
});

function addProof(
    { collection }: BatchInput,
    list: Field,
    proof: EncryptionProof
): Field {
    proof.verify();
    proof.publicInput.collection.assertEquals(
        collection,
        'Incorrect collection'
    );
    return proof.publicInput.addTo(list);
}

class EncryptionBatchProof extends ZkProgram.Proof(EncryptionBatchProgram) {}

/**
 * Entries of a transaction, dispatched as one action. Unused entries are zero.
 */
class Submission extends Struct({
    // Number of used entries, from 1 to ENTRIES_PER_BATCH
    count: Field,
    entries: Provable.Array(Entry, ENTRIES_PER_BATCH),
}) {}

class EncryptionBatch extends Struct({
    submission: Submission,
    limits: Provable.Array(EntryLimits, ENTRIES_PER_BATCH),
}) {
    static from(encryptions: { entry: Entry; limits: EntryLimits }[]) {
        if (encryptions.length > ENTRIES_PER_BATCH)
            throw new Error('Too many entries!');
        let zero = { minimum: Field(0), maximum: Field(0) };
        return new EncryptionBatch({
            submission: new Submission({
                count: Field(encryptions.length),
                entries: range(ENTRIES_PER_BATCH).map(
                    (i) => encryptions[i]?.entry ?? Entry.empty()
                ),
            }),
            limits: range(ENTRIES_PER_BATCH).map(
                (i) => encryptions[i]?.limits ?? new EntryLimits(zero)
            ),
        });
    }

    /**
     * Prove that all used entries are valid for a collection, and that the
     * others are zero. Limits and contexts still have to be checked.
     * @param collection Hash of the collection
     */
    verify(collection: Field, proof: EncryptionBatchProof) {
        proof.verify();
        proof.publicInput.collection.assertEquals(
            collection,
            'Incorrect collection'
        );
        proof.publicInput.list.assertEquals(0, 'Missing entries');
        let { count, entries } = this.submission;
        let list = Field(0);
        Utils.lengthMask(count, ENTRIES_PER_BATCH).forEach((isUsed, i) => {
            let isEmpty = Field(1).sub(isUsed).seal();
            [
                ...Entry.toFields(entries[i]),
                ...EntryLimits.toFields(this.limits[i]),
            ].forEach((e) =>
                e.mul(isEmpty).assertEquals(0, 'Unused entry is not empty')
            );
            let next = EncryptionInput.from(
                collection,
                entries[i],
                this.limits[i]
            ).addTo(list);
            list = Provable.if(isUsed.equals(1), next, list);
        });
        list.assertEquals(proof.publicOutput, 'Incorrect entries');
    }
}

type Encryption = {
    entry: Entry;
    limits: EntryLimits;
    proof: EncryptionProof;
};

/**
 * Encrypt one group of a vector and prove it, on the user's device
 * @param group Position of the group in the vector
 * @param values Values of the group, missing ones are zero
 * @param context Checked by the use case, and public
 * @param limits Limits for the sum of the values, required by the use case.
 * These are public
 */
async function proveEncryption(
    collection: Collection,
    {
        group,
        values,
        context,
        limits,
    }: {
        group: number;
        values: bigint[];
        context: Field;
        limits: { minimum: bigint; maximum: bigint };
    }
): Promise<Encryption> {
    if (values.length > GROUP_SIZE) throw new Error('Too many values!');
    let fields = range(GROUP_SIZE).map((i) => Field(values[i] ?? 0n));
    let randoms = fields.map(() => Scalar.random());
    let entry = new Entry({
        context,
        group: Field(group),
        R: randoms.map((e) => Group.generator.scale(e)),
        M: randoms.map((e, i) =>
            Group.generator.scale(fields[i]).add(collection.publicKey.scale(e))
        ),
    });
    let entryLimits = new EntryLimits({
        minimum: Field(limits.minimum),
        maximum: Field(limits.maximum),
    });
    let { proof } = await EncryptionProgram.encrypt(
        EncryptionInput.from(collection.hash(), entry, entryLimits),
        collection,
        fields,
        randoms
    );
    return { entry, limits: entryLimits, proof };
}

/**
 * Combine encryptions of one collection, in order. Anyone can do it.
 */
async function proveBatch(
    encryptions: Encryption[]
): Promise<{ batch: EncryptionBatch; proof: EncryptionBatchProof }> {
    if (encryptions.length === 0) throw new Error('Missing entries!');
    let batch = EncryptionBatch.from(encryptions);
    let { collection } = encryptions[0].proof.publicInput;
    let proofs: EncryptionBatchProof[] = [];
    let list = Field(0);
    for (let i = 0; i < encryptions.length; i += 2) {
        let input = new BatchInput({ collection, list });
        let [first, second] = encryptions.slice(i, i + 2);
        let { proof } = second
            ? await EncryptionBatchProgram.two(input, first.proof, second.proof)
            : await EncryptionBatchProgram.one(input, first.proof);
        proofs.push(proof as EncryptionBatchProof);
        list = proof.publicOutput;
    }
    while (proofs.length > 1) {
        let merged: EncryptionBatchProof[] = [];
        for (let i = 0; i < proofs.length; i += 2) {
            let [first, second] = proofs.slice(i, i + 2);
            merged.push(
                second
                    ? ((
                          await EncryptionBatchProgram.merge(
                              first.publicInput,
                              first,
                              second
                          )
                      ).proof as EncryptionBatchProof)
                    : first
            );
        }
        proofs = merged;
    }
    return { batch, proof: proofs[0] };
}
