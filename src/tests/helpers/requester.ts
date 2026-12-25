import {
    AccountUpdate,
    DeployArgs,
    Field,
    Permissions,
    PrivateKey,
    PublicKey,
    SmartContract,
    State,
    method,
    state,
} from 'o1js';
import {
    Collection,
    DecryptionResult,
    Encryption,
    EncryptionBatch,
    EncryptionBatchProof,
    NextKey,
    QueueSum,
    REQUESTER_STATE_INDEX,
    RequesterContract,
    SumProof,
    Tally,
    TotalProof,
    deployRequester,
    fetchSubmissions,
    proveBatch,
    proveEncryption,
    proveSum,
    proveTotal,
    readResult,
} from '../../index.js';
import { TestRequest } from './request.js';

export { MAXIMUM, UseCase, TestRequester };

const MAXIMUM = 100n;

/**
 * A small use case: everyone can add entries of at most MAXIMUM.
 * Real ones have to restrict who can start and stop, and repeated entries.
 */
class UseCase extends SmartContract {
    @state(PublicKey) requester = State<PublicKey>();
    // Hash of a result
    @state(Field) result = State<Field>();

    async deploy(args?: DeployArgs & { requester: PublicKey }) {
        await super.deploy(args);
        if (args) this.requester.set(args.requester);
    }

    private getRequester() {
        return new RequesterContract(this.requester.getAndRequireEquals());
    }

    @method async start(groups: Field, next: NextKey) {
        await this.getRequester().useKey(groups, next);
    }

    @method async submit(batch: EncryptionBatch, proof: EncryptionBatchProof) {
        batch.limits.forEach((e) =>
            e.maximum.assertLessThanOrEqual(Field(MAXIMUM), 'Limit is too high')
        );
        await this.getRequester().addEncryptions(batch, proof);
    }

    @method async stop() {
        await this.getRequester().stop();
    }

    @method async read(
        account: PublicKey,
        tally: Tally,
        result: DecryptionResult
    ) {
        let requester = this.requester.getAndRequireEquals();
        this.result.set(readResult(requester, account, tally, result).hash());
    }
}

/**
 * A use case, its requester and its request contract on a local network
 */
class TestRequester {
    useCase = new UseCase(this.useCaseKey.toPublicKey());
    contract = new RequesterContract(this.key.toPublicKey());

    constructor(
        readonly request: TestRequest,
        readonly minimumEntries = 2,
        readonly useCaseKey = PrivateKey.random(),
        readonly key = PrivateKey.random()
    ) {}

    static async create(
        request: TestRequest,
        {
            minimumEntries = 2,
            ...options
        }: Parameters<TestRequester['deploy']>[0] & {
            minimumEntries?: number;
        } = {}
    ) {
        let test = new TestRequester(request, minimumEntries);
        await test.deploy(options);
        return test;
    }

    /**
     * Deploy the use case and the requester, and create the request contract
     */
    async deploy({
        slot = REQUESTER_STATE_INDEX.TALLY,
        permissions,
    }: { slot?: number; permissions?: Permissions } = {}) {
        let { request, contract, useCase, minimumEntries } = this;
        let { registry, committee } = request;
        await committee.send(async () => {
            AccountUpdate.fundNewAccount(committee.server, 3);
            await useCase.deploy({ requester: contract.address });
            await deployRequester(
                contract,
                useCase,
                { requestContract: request.contract.address, minimumEntries },
                permissions
            );
        }, [this.useCaseKey, this.key]);
        await registry.register(
            request.key,
            registry.getConfig(contract.address, { slot: Field(slot) })
        );
    }

    get committee() {
        return this.request.committee;
    }

    getNextKey(key: number, previousKey?: number): NextKey {
        return NextKey.create(
            this.committee.contract.address,
            this.committee.storage,
            this.request.storage,
            key,
            previousKey
        );
    }

    async start(key: number, groups: number, previousKey?: number) {
        await this.committee.send(() =>
            this.useCase.start(Field(groups), this.getNextKey(key, previousKey))
        );
        return this.getCollection(key, groups);
    }

    getCollection(key: number, groups: number) {
        return new Collection({
            account: this.request.contract.address,
            key: Field(key),
            publicKey: this.request.keys.publicKeys[key],
            groups: Field(groups),
        });
    }

    encrypt(
        collection: Collection,
        group: number,
        values: bigint[],
        maximum = MAXIMUM
    ): Promise<Encryption> {
        return proveEncryption(collection, {
            group,
            values,
            context: Field(0),
            limits: { minimum: 0n, maximum },
        });
    }

    async submit(encryptions: Encryption[]) {
        let { batch, proof } = await proveBatch(encryptions);
        await this.committee.send(() => this.useCase.submit(batch, proof));
    }

    async stop() {
        await this.committee.send(() => this.useCase.stop());
    }

    /**
     * Prove the total of a stopped collection, from public data
     */
    async prove(
        collection: Collection,
        {
            minimum = this.minimumEntries,
            groups = Number(collection.groups),
        } = {}
    ) {
        let { start, queue, submissions } = await fetchSubmissions(
            this.contract.address,
            collection.hash()
        );
        let sums = new QueueSum(queue);
        let sumProof = await proveSum(sums, submissions);
        let { proof, total } = await proveTotal(sums, { minimum, groups });
        return { start, sumProof, totalProof: proof, total };
    }

    async publish(
        collection: Collection,
        {
            start,
            sumProof,
            totalProof,
        }: { start: Field; sumProof: SumProof; totalProof: TotalProof }
    ) {
        await this.committee.send(() =>
            this.contract.publishTotal(collection, start, sumProof, totalProof)
        );
    }

    async read(tally: Tally, result: DecryptionResult) {
        await this.committee.send(() =>
            this.useCase.read(this.request.contract.address, tally, result)
        );
    }
}
