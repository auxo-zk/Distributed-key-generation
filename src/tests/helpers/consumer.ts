import {
    AccountUpdate,
    DeployArgs,
    Field,
    Group,
    PublicKey,
    SmartContract,
    State,
    method,
    state,
} from 'o1js';
import { KeyReference } from '../../index.js';

export { Consumer };

/**
 * A minimal contract that only uses keys reserved for itself
 */
class Consumer extends SmartContract {
    @state(PublicKey) registry = State<PublicKey>();
    @state(Group) publicKey = State<Group>();
    @state(Field) index = State<Field>();

    async deploy(args?: DeployArgs & { registry: PublicKey }) {
        await super.deploy(args);
        if (args) this.registry.set(args.registry);
    }

    @method async use(reference: KeyReference) {
        let registry = this.registry.getAndRequireEquals();
        this.index.set(reference.verify(registry, this.address));
        this.publicKey.set(reference.key.publicKey);
    }

    static async create(
        registry: PublicKey,
        payer: PublicKey,
        address: PublicKey
    ): Promise<Consumer> {
        AccountUpdate.fundNewAccount(payer);
        let consumer = new Consumer(address);
        await consumer.deploy({ registry });
        return consumer;
    }
}
