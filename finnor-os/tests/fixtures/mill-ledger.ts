// Independent shop records. No preferred buyer or packaged alternative.
export function millLedger(start: number) {
  const at = (hours: number) => new Date(start + hours * 3_600_000).toISOString();
  return [
    `Inventory report at ${at(-1)}. One cedar log and one sawyer shift are free.
     All stores listed in the book hold valid permits. Keep goods until ${at(18)}.
     Surplus pieces are recycled at no extra cost.`,
    `Batch Alder. At ${at(5)}, take one log and reserve the sawyer.
     The batch ends at ${at(8)}. It produces four battens and three pegs.
     Processing costs USD 74 per batch, payable at start.`,
    `Shipping rates. One log costs USD 6 to deliver. Battens cost USD 9 per shipment and pegs cost USD 5 per shipment.
     Processed goods require permit Ridge. The permit costs USD 19 on first use.
     No permit required for a log. Licensed stores may buy both products.`,
    `Binding orders expire at ${at(4)}. Store Loft bids USD 63 for one log at ${at(6)}.
     Store Cross bids USD 92 for four battens at ${at(12)}. Store Hills bids USD 81 for three pegs at ${at(11)}.
     Each order is for the whole quantity, settled on delivery.
     Shipping costs are payable at pickup. No additional expenses or revenues apply.`,
  ];
}
