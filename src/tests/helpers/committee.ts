import {
    AccountUpdate,
    Field,
    Group,
    Mina,
    PrivateKey,
    PublicKey,
    Scalar,
    UInt32,
    UInt64,
} from 'o1js';
import {
    BatchRecord,
    CommitteeContract,
    CommitteeRegistryContract,
    CommitteeSettings,
    CommitteeStorage,
    Dealing,
    DealingInput,
    DealingProgram,
    DealingProof,
    DealingSecrets,
    KeyReference,
    KeyTree,
    RegistryStorage,
    ReservationRecord,
    ReserveMode,
    ReservedKey,
    Committee,
    SettlementProof,
    calculateSessionId,
    computeDealing,
    decryptShares,
    fetchBatchActions,
    getCommitteeVerificationKey,
    proveSettlement,
} from '../../index.js';
import { calculateSecretKey, range } from './dealing.js';

export { TestCommittee, TestRegistry, WINDOW, createSettings, range };

const WINDOW = 100;

const createSettings = (
    changes: Partial<{
        window: UInt32;
        poolLimit: UInt32;
        reserveMode: Field;
        price: UInt64;
        treasury: PublicKey;
    }> = {}
) =>
    new CommitteeSettings({
        window: UInt32.from(WINDOW),
        poolLimit: UInt32.from(14),
        reserveMode: ReserveMode.OWNER,
        price: UInt64.zero,
        treasury: PublicKey.empty(),
        ...changes,
    });

type LocalBlockchain = Awaited<ReturnType<typeof Mina.LocalBlockchain>>;

/**
 * A registry on a local network
 */
class TestRegistry {
    contract = new CommitteeRegistryContract(this.key.toPublicKey());
    storage = new RegistryStorage();
    server: Mina.TestPublicKey;
    owner: Mina.TestPublicKey;

    constructor(
        readonly network: LocalBlockchain,
        readonly key = PrivateKey.random(),
        [owner, server]: Mina.TestPublicKey[] = network.testAccounts
    ) {
        this.owner = owner;
        this.server = server;
    }

    static async create(network: LocalBlockchain): Promise<TestRegistry> {
        let test = new TestRegistry(network);
        await test.deploy();
        return test;
    }

    async deploy() {
        await this.send(async () => {
            AccountUpdate.fundNewAccount(this.server);
            await this.contract.deploy();
        }, [this.key]);
    }

    async send(call: () => Promise<void>, keys: PrivateKey[] = []) {
        let tx = await Mina.transaction(this.server, call);
        await tx.prove();
        await tx.sign([this.server.key, ...keys]).send();
    }

    async register(
        key: PrivateKey,
        settings = createSettings(),
        owner: PublicKey = this.owner,
        verificationKey = getCommitteeVerificationKey(),
        witness = this.storage.getNextWitness(),
        signers = [key]
    ) {
        let address = key.toPublicKey();
        await this.send(async () => {
            AccountUpdate.fundNewAccount(this.server);
            await this.contract.create(
                address,
                owner,
                settings,
                verificationKey,
                witness
            );
        }, signers);
        this.storage.append(address);
    }
}

/**
 * A committee contract on a local network, and its members
 */
class TestCommittee {
    slot = 1000;
    contract = new CommitteeContract(this.key.toPublicKey());
    owner: Mina.TestPublicKey;
    // Submits transactions, and has no authority
    server: Mina.TestPublicKey;
    storage = new CommitteeStorage();
    secretKeys: Scalar[] = [];
    committee!: Committee;
    // Dealings of the latest batch
    dealings: Dealing[] = [];

    constructor(
        readonly registry: TestRegistry,
        readonly key = PrivateKey.random()
    ) {
        ({ owner: this.owner, server: this.server } = registry);
    }

    static async create(
        network: LocalBlockchain,
        settings = createSettings()
    ): Promise<TestCommittee> {
        let test = new TestCommittee(await TestRegistry.create(network));
        network.setGlobalSlot(test.slot);
        await test.registry.register(test.key, settings);
        return test;
    }

    get network() {
        return this.registry.network;
    }

    getReference(
        key: ReservedKey,
        roots: { batchesRoot: Field; reservationsRoot: Field } = this.storage
    ): KeyReference {
        let { contract, registry } = this;
        return new KeyReference({
            registryRoot: registry.storage.root,
            committee: contract.address,
            committeeWitness: registry.storage.getAccountWitness(
                contract.address
            ),
            batchesRoot: roots.batchesRoot,
            reservationsRoot: roots.reservationsRoot,
            key,
        });
    }

    send(call: () => Promise<void>, keys: PrivateKey[] = []) {
        return this.registry.send(call, keys);
    }

    sendAsOwner(call: () => Promise<void>) {
        return this.send(call, [this.owner.key]);
    }

    /**
     * Every transaction can be included in a different slot
     */
    wait(slots: number) {
        this.slot += slots;
        this.network.setGlobalSlot(this.slot);
    }

    async setCommittee(N: number, T: number) {
        let secretKeys = range(N).map(() => Scalar.random());
        let committee = Committee.fromKeys(
            T,
            secretKeys.map((e) => Group.generator.scale(e))
        );
        await this.sendAsOwner(() => this.contract.setCommittee(committee));
        this.secretKeys = secretKeys;
        this.committee = committee;
    }

    async open() {
        await this.send(() =>
            this.contract.open(UInt32.from(this.slot + WINDOW + 5))
        );
    }

    get session(): Field {
        return calculateSessionId(
            this.contract.address,
            this.contract.session.get()
        );
    }

    async createDealing(
        dealer: number,
        session = this.session
    ): Promise<[Dealing, DealingProof]> {
        let input = new DealingInput({
            session,
            committeeHash: this.committee.hash(),
            dealer: Field(dealer),
        });
        let secrets = DealingSecrets.random(this.secretKeys[dealer]);
        let { proof } = await DealingProgram.deal(
            input,
            this.committee,
            secrets
        );
        return [
            computeDealing(input, this.committee, secrets),
            proof as DealingProof,
        ];
    }

    async submit(dealing: Dealing, proof: DealingProof) {
        this.wait(1);
        await this.send(() => this.contract.deal(dealing, proof));
        return dealing;
    }

    async deal(dealer: number) {
        return this.submit(...(await this.createDealing(dealer)));
    }

    async close() {
        this.wait(WINDOW + 10);
        await this.send(() => this.contract.close());
    }

    fetchActions() {
        return fetchBatchActions(
            this.contract.address,
            this.contract.cursor.get(),
            this.session
        );
    }

    settle(actions: Field[][]) {
        return proveSettlement(
            {
                session: this.session,
                committee: this.committee,
                start: this.contract.cursor.get(),
            },
            actions
        );
    }

    /**
     * Event emitted by the latest transaction
     */
    async getEvent(type: string): Promise<unknown> {
        let [latest] = await this.contract.fetchEvents();
        if (latest.type !== type) throw new Error('Unexpected event!');
        return latest.event.data;
    }

    async finalize(proof: SettlementProof, keys: KeyTree) {
        await this.send(() =>
            this.contract.finalize(proof, this.storage.getBatchWitness())
        );
        this.storage.addBatch(
            (await this.getEvent('finalized')) as BatchRecord,
            keys
        );
    }

    /**
     * Reserve keys, paid by the server unless the owner signs
     */
    async reserve(customer: PublicKey, count: number, keys: PrivateKey[] = []) {
        await this.send(
            () =>
                this.contract.reserveKey(
                    customer,
                    UInt32.from(count),
                    this.storage.getReservationWitness()
                ),
            keys
        );
        this.storage.addReservation(
            (await this.getEvent('reserved')) as ReservationRecord
        );
    }

    /**
     * Run a complete batch
     */
    async generateKeys(dealers: number[]): Promise<KeyTree> {
        await this.open();
        this.dealings = [];
        for (let dealer of dealers) this.dealings.push(await this.deal(dealer));
        await this.close();
        let { proof, keys } = await this.settle(await this.fetchActions());
        if (!keys) throw new Error('Not enough dealers!');
        await this.finalize(proof, keys);
        return keys;
    }

    async abort(proof: SettlementProof) {
        await this.send(() => this.contract.abort(proof));
    }

    /**
     * Shares of all members: [member][key]
     */
    getShares(dealings: Dealing[]): Scalar[][] {
        return this.secretKeys.map((secretKey, member) => {
            let decrypted = dealings.map((e) =>
                decryptShares(e, member, secretKey)
            );
            return decrypted[0].map((_, key) =>
                Scalar.from(
                    decrypted.reduce((sum, e) => sum + e[key].toBigInt(), 0n)
                )
            );
        });
    }

    /**
     * Whether members' shares match all keys derived by a settlement
     */
    checkKeys(dealings: Dealing[], entries: Group[][]): boolean {
        let shares = this.getShares(dealings);
        let isKeyOf = (secret: Scalar, key: Group) =>
            Group.generator.scale(secret).equals(key).toBoolean();
        let ids = range(Number(this.committee.T)).map(
            (e) => shares.length - 1 - e
        );
        return entries.every(
            ([publicKey, ...publicShares], key) =>
                publicShares.length === shares.length &&
                publicShares.every((e, j) => isKeyOf(shares[j][key], e)) &&
                isKeyOf(
                    calculateSecretKey(
                        ids,
                        ids.map((e) => shares[e][key])
                    ),
                    publicKey
                )
        );
    }
}
