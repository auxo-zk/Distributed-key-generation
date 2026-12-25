import { Bool, Field, Group, Poseidon, Provable, Struct } from 'o1js';
import { ENC_LIMITS } from '../constants.js';

export {
    GROUP_SIZE,
    MAX_GROUPS,
    CHUNK_SIZE,
    MAX_CHUNKS,
    range,
    sum,
    lengthMask,
    ChunkPoints,
    ChunkHashes,
    hashPoints,
    PackedValues,
    hashPacked,
    packValues,
    EncryptedTotal,
};

/**
 * Values of a vector covered by each encryption proof
 */
const GROUP_SIZE = 16;

const MAX_GROUPS = ENC_LIMITS.DIMENSION / GROUP_SIZE;

/**
 * Values of a vector covered by each response: 9 groups.
 * Proofs stay below 2^15 rows
 */
const CHUNK_SIZE = 9 * GROUP_SIZE;

const MAX_CHUNKS = ENC_LIMITS.DIMENSION / CHUNK_SIZE;

/**
 * Decrypted values have less than 64 bits
 */
const VALUE_BITS = 64;

const VALUES_PER_FIELD = 3;

const PACKED_SIZE = CHUNK_SIZE / VALUES_PER_FIELD;

const range = (length: number) => [...Array(length).keys()];

const sum = (values: Field[]) =>
    values.reduce((total, e) => total.add(e), Field(0)).seal();

/**
 * Prove 1 <= length <= size, and return `length` ones followed by zeros
 */
function lengthMask(length: Field, size: number): Field[] {
    let mask = Provable.witness(Provable.Array(Field, size), () =>
        [...Array(size).keys()].map((i) =>
            Field(BigInt(i) < length.toBigInt() ? 1 : 0)
        )
    );
    mask.forEach((e, i) => {
        e.assertBool();
        // A zero can not be followed by a one
        if (i > 0) e.mul(Field(1).sub(mask[i - 1])).assertEquals(0);
    });
    mask[0].assertEquals(1);
    mask.reduce((sum, e) => sum.add(e)).assertEquals(length);
    return mask;
}

class ChunkPoints extends Struct({
    points: Provable.Array(Group, CHUNK_SIZE),
}) {
    hash(): Field {
        return hashPoints(this.points);
    }
}

/**
 * One hash for each chunk of a vector, zero for unused chunks
 */
class ChunkHashes extends Struct({
    hashes: Provable.Array(Field, MAX_CHUNKS),
}) {
    static empty() {
        return new ChunkHashes({
            hashes: range(MAX_CHUNKS).map(() => Field(0)),
        });
    }

    static from(hashes: Field[]) {
        return new ChunkHashes({
            hashes: range(MAX_CHUNKS).map((i) => hashes[i] ?? Field(0)),
        });
    }

    hash(): Field {
        return Poseidon.hashWithPrefix('dkg-chunks', this.hashes);
    }

    /**
     * Prove that the index is in range
     */
    get(index: Field): Field {
        let mask = this.hashes.map((_, i) => index.equals(i).toField());
        sum(mask).assertEquals(1, 'Incorrect chunk');
        return sum(this.hashes.map((e, i) => e.mul(mask[i])));
    }

    set(index: Field, value: Field): ChunkHashes {
        return new ChunkHashes({
            hashes: this.hashes.map((e, i) =>
                Provable.if(index.equals(i), value, e)
            ),
        });
    }
}

function hashPoints(points: Group[]): Field {
    return Poseidon.hashWithPrefix(
        'dkg-points',
        points.flatMap((e) => [e.x, e.y])
    );
}

/**
 * All values of a vector, packed. Unused chunks are zero.
 */
class PackedValues extends Struct({
    fields: Provable.Array(Field, MAX_CHUNKS * PACKED_SIZE),
}) {
    static fromValues(values: bigint[]): PackedValues {
        if (values.length > MAX_CHUNKS * CHUNK_SIZE)
            throw new Error('Too many values!');
        return new PackedValues({
            fields: packValues(
                range(MAX_CHUNKS * CHUNK_SIZE).map((i) =>
                    Field(values[i] ?? 0n)
                )
            ),
        });
    }

    toValues(): bigint[] {
        return this.fields.flatMap((e) =>
            range(VALUES_PER_FIELD).map(
                (i) =>
                    (e.toBigInt() >> BigInt(i * VALUE_BITS)) &
                    ((1n << BigInt(VALUE_BITS)) - 1n)
            )
        );
    }

    /**
     * @param isUsed Whether each chunk is used, other chunks must be zero
     */
    hashChunks(isUsed: Bool[]): ChunkHashes {
        return new ChunkHashes({
            hashes: isUsed.map((used, i) => {
                let chunk = this.fields.slice(
                    i * PACKED_SIZE,
                    (i + 1) * PACKED_SIZE
                );
                chunk.forEach((e) =>
                    e.mul(used.not().toField()).assertEquals(0)
                );
                return Provable.if(used, hashPacked(chunk), Field(0));
            }),
        });
    }
}

const hashPacked = (fields: Field[]) =>
    Poseidon.hashWithPrefix('dkg-values', fields);

/**
 * Values must have less than 64 bits
 */
function packValues(values: Field[]): Field[] {
    return range(values.length / VALUES_PER_FIELD).map((i) =>
        sum(
            values
                .slice(i * VALUES_PER_FIELD, (i + 1) * VALUES_PER_FIELD)
                .map((e, j) => e.mul(1n << BigInt(j * VALUE_BITS)))
        )
    );
}

/**
 * Sum of encrypted vectors: R = r * G and M = m * G + r * publicKey.
 * Entries that nobody has encrypted are zero.
 */
class EncryptedTotal {
    readonly R: ChunkPoints[];
    readonly M: ChunkPoints[];

    constructor(R: Group[], M: Group[]) {
        if (R.length !== M.length) throw new Error('Mismatched length!');
        if (R.length < 1 || R.length > MAX_CHUNKS * CHUNK_SIZE)
            throw new Error('Invalid length!');
        let split = (points: Group[]) =>
            range(Math.ceil(points.length / CHUNK_SIZE)).map(
                (i) =>
                    new ChunkPoints({
                        points: range(CHUNK_SIZE).map(
                            (j) => points[i * CHUNK_SIZE + j] ?? Group.zero
                        ),
                    })
            );
        this.R = split(R);
        this.M = split(M);
    }

    get chunks(): number {
        return this.R.length;
    }

    get hashesOfR(): ChunkHashes {
        return ChunkHashes.from(this.R.map((e) => e.hash()));
    }

    get hashesOfM(): ChunkHashes {
        return ChunkHashes.from(this.M.map((e) => e.hash()));
    }
}
