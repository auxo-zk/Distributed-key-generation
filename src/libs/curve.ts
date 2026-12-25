import { Field, Group } from 'o1js';

export { maskPoint };

/**
 * Replace a point by zero if the mask is 0
 */
function maskPoint(mask: Field, point: Group): Group {
    return Group.from(point.x.mul(mask).seal(), point.y.mul(mask).seal());
}
