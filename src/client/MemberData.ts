import { Provable, PublicKey } from 'o1js';
import { ChunkPoints, MAX_CHUNKS } from '../libs/vector.js';
import { Dealing, DealingProof } from '../programs/Dealing.js';
import { ResponseProof } from '../programs/Response.js';
import { Committee } from '../storages/CommitteeStorage.js';
import { KeyWitness } from '../storages/KeyStorage.js';
import { CommitteeWitness } from '../storages/RegistryStorage.js';
import { INST_LIMITS } from '../constants.js';

export {
    BatchTask,
    BatchTaskJSON,
    RequestTask,
    RequestTaskJSON,
    DealingSubmission,
    DealingSubmissionJSON,
    ResponseSubmission,
    ResponseSubmissionJSON,
};

/**
 * Data exchanged between a server and members. Nothing in it is secret, and
 * members do not trust it: see Member for their checks.
 */

type JSONOf<T extends { toJSON: (value: never) => unknown }> = ReturnType<
    T['toJSON']
>;

type ProofJSON = ReturnType<DealingProof['toJSON']>;

/**
 * Parsing does not check the length of arrays
 */
function requireSize<T>(type: Provable<T>, value: T) {
    if (type.toFields(value).length !== type.sizeInFields())
        throw new Error('Incorrect length!');
}

function committeeFromJSON(json: JSONOf<typeof Committee>): Committee {
    let committee = new Committee(Committee.fromJSON(json));
    requireSize(Committee, committee);
    return committee;
}

function dealingFromJSON(json: JSONOf<typeof Dealing>): Dealing {
    let dealing = new Dealing(Dealing.fromJSON(json));
    requireSize(Dealing, dealing);
    return dealing;
}

function pointsFromJSON(json: JSONOf<typeof ChunkPoints>): ChunkPoints {
    let points = new ChunkPoints(ChunkPoints.fromJSON(json));
    requireSize(ChunkPoints, points);
    return points;
}

type BatchTaskJSON = {
    address: string;
    committee: JSONOf<typeof Committee>;
    witness: unknown;
};

/**
 * What a member needs to deal in the open batch of a committee
 */
class BatchTask {
    /**
     * @param address Committee contract
     * @param witness Record of the contract in the committee registry
     */
    constructor(
        readonly address: PublicKey,
        readonly committee: Committee,
        readonly witness: CommitteeWitness
    ) {}

    toJSON(): BatchTaskJSON {
        return {
            address: this.address.toBase58(),
            committee: Committee.toJSON(this.committee),
            witness: CommitteeWitness.toJSON(this.witness),
        };
    }

    static fromJSON(json: BatchTaskJSON): BatchTask {
        return new BatchTask(
            PublicKey.fromBase58(json.address),
            committeeFromJSON(json.committee),
            CommitteeWitness.fromJSON(json.witness as never)
        );
    }
}

type RequestTaskJSON = {
    address: string;
    witness: unknown;
    committee: JSONOf<typeof Committee>;
    dealings: JSONOf<typeof Dealing>[];
    keyWitness: unknown;
    points: JSONOf<typeof ChunkPoints>[];
};

/**
 * What a member needs to respond to the open request of a request contract.
 * Only `keyWitness` differs between members.
 */
class RequestTask {
    readonly address: PublicKey;
    // Record of the contract in the request registry
    readonly witness: CommitteeWitness;
    // Committee that generated the key, its members can be different now
    readonly committee: Committee;
    // The counted dealings of the key's batch, one for each dealer
    readonly dealings: Dealing[];
    // Public share of the member in the key tree of the batch
    readonly keyWitness: KeyWitness;
    // Points R of the total
    readonly points: ChunkPoints[];

    constructor(data: Omit<RequestTask, 'toJSON'>) {
        this.address = data.address;
        this.witness = data.witness;
        this.committee = data.committee;
        this.dealings = data.dealings;
        this.keyWitness = data.keyWitness;
        this.points = data.points;
    }

    toJSON(): RequestTaskJSON {
        return {
            address: this.address.toBase58(),
            witness: CommitteeWitness.toJSON(this.witness),
            committee: Committee.toJSON(this.committee),
            dealings: this.dealings.map((e) => Dealing.toJSON(e)),
            keyWitness: KeyWitness.toJSON(this.keyWitness),
            points: this.points.map((e) => ChunkPoints.toJSON(e)),
        };
    }

    static fromJSON(json: RequestTaskJSON): RequestTask {
        if (
            json.dealings.length > INST_LIMITS.MEMBER ||
            json.points.length > MAX_CHUNKS
        )
            throw new Error('Incorrect length!');
        return new RequestTask({
            address: PublicKey.fromBase58(json.address),
            witness: CommitteeWitness.fromJSON(json.witness as never),
            committee: committeeFromJSON(json.committee),
            dealings: json.dealings.map(dealingFromJSON),
            keyWitness: KeyWitness.fromJSON(json.keyWitness as never),
            points: json.points.map(pointsFromJSON),
        });
    }
}

type DealingSubmissionJSON = {
    address: string;
    dealing: JSONOf<typeof Dealing>;
    proof: ProofJSON;
};

/**
 * Arguments of CommitteeContract.deal, which anyone can send
 */
class DealingSubmission {
    constructor(
        readonly address: PublicKey,
        readonly dealing: Dealing,
        readonly proof: DealingProof
    ) {}

    toJSON(): DealingSubmissionJSON {
        return {
            address: this.address.toBase58(),
            dealing: Dealing.toJSON(this.dealing),
            proof: this.proof.toJSON(),
        };
    }

    static async fromJSON(
        json: DealingSubmissionJSON
    ): Promise<DealingSubmission> {
        return new DealingSubmission(
            PublicKey.fromBase58(json.address),
            dealingFromJSON(json.dealing),
            (await DealingProof.fromJSON(json.proof)) as DealingProof
        );
    }
}

type ResponseSubmissionJSON = {
    address: string;
    points: JSONOf<typeof ChunkPoints>;
    proof: ProofJSON;
};

/**
 * Arguments of RequestContract.respond, which anyone can send
 */
class ResponseSubmission {
    constructor(
        readonly address: PublicKey,
        readonly points: ChunkPoints,
        readonly proof: ResponseProof
    ) {}

    toJSON(): ResponseSubmissionJSON {
        return {
            address: this.address.toBase58(),
            points: ChunkPoints.toJSON(this.points),
            proof: this.proof.toJSON(),
        };
    }

    static async fromJSON(
        json: ResponseSubmissionJSON
    ): Promise<ResponseSubmission> {
        return new ResponseSubmission(
            PublicKey.fromBase58(json.address),
            pointsFromJSON(json.points),
            (await ResponseProof.fromJSON(json.proof)) as ResponseProof
        );
    }
}
