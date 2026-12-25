import { Utils } from '@auxo-dev/auxo-libs';

export { getOffset };

/**
 * Start of all sums of points. Verification keys depend on its prefix
 */
const getOffset = () => Utils.getOffset('dkg-sum-offset');
