export interface GuideDisplay {
  bindingPath: string; destinationPath: string;
  profileName?: string; agent?: string;
  instructionsBefore?: string; instructionsAfter?: string;
  requiresExactReview: boolean;
}
export interface GuideView {
  display?: GuideDisplay;
  bindingBefore: string; bindingAfter: string;
  controlledBefore: string; controlledAfter: string;
  destination: string; restoreDestination?: "bytes" | "absent";
}
