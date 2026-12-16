/** Values copied from the verified ICN source (ProtocolConstants.sol and the storage enums). */

/** `NodeType` in ILinkStakingStorage.sol. */
export const NodeType = { ScalerNode: 0, HyperNode: 1 } as const;
export type NodeTypeId = (typeof NodeType)[keyof typeof NodeType];
export const nodeTypeName = (id: NodeTypeId): "ScalerNode" | "HyperNode" => (id === 0 ? "ScalerNode" : "HyperNode");

/** `ProtocolScalerNodeStatus` in IICNRegistryStorage.sol, as returned by getProtocolScalerNodeStatus. */
export const ScalerNodeStatus = ["None", "Registered", "Active", "Booked", "Offboarded"] as const;
export type ScalerNodeStatusName = (typeof ScalerNodeStatus)[number];

/** 1e18: ICNT decimals, and the contracts' fixed-point precision for rates. */
export const WAD = 10n ** 18n;
/** ICNT total supply, used by the contracts to compute the collateralization rate. */
export const ICNT_TOTAL_SUPPLY = 700_000_000n * WAD;
export const ONE_DAY = 86_400;
