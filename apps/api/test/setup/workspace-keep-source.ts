// two specs spy on exports of the @repo/layers namespace, and an export of a package that Node loads from dist cannot
// be redefined
export const KEEP_SOURCE = ['@repo/layers'];
