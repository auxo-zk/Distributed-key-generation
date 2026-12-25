import { Bool, Field, Group, Poseidon } from 'o1js';

export { maskPoint, getOffset, toPoints, toCoordinates, select, selectPoint };

/**
 * Replace a point by zero if the mask is 0
 */
function maskPoint(mask: Field, point: Group): Group {
    return Group.from(point.x.mul(mask).seal(), point.y.mul(mask).seal());
}

/**
 * Sums start from a point whose discrete logarithm is unknown. They can not
 * reach zero, which allows cheaper additions.
 */
let offset: Group | undefined;

function getOffset(): Group {
    return (offset ??= Poseidon.hashToGroup([
        ...'dkg-sum-offset'.split('').map((e) => Field(e.charCodeAt(0))),
    ]));
}

const toPoints = (fields: Field[]) =>
    [...Array(fields.length / 2).keys()].map((i) =>
        Group.from(fields[2 * i], fields[2 * i + 1])
    );

const toCoordinates = (points: Group[]) => points.flatMap((e) => [e.x, e.y]);

const select = (condition: Bool, x: Field, y: Field) =>
    y.add(condition.toField().mul(x.sub(y))).seal();

const selectPoint = (condition: Bool, a: Group, b: Group) =>
    Group.from(select(condition, a.x, b.x), select(condition, a.y, b.y));
