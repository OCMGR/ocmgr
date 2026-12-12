export function drainFixtureTimes(since: Date): { older: Date; clean: Date };

export interface PlanNode {
  'Node Type': string;
  Plans?: PlanNode[];
  [key: string]: unknown;
}
export interface ExplainDocument {
  Plan: PlanNode;
  'Planning Time'?: number;
  'Execution Time'?: number;
}
export function summarizePlan(document: ExplainDocument): {
  planningMs: number | undefined;
  executionMs: number | undefined;
  nodes: {
    path: string;
    nodeType: string;
    relation?: string;
    index?: string;
    loops: number;
    rowsReturnedPerLoop: number;
    rowsRemovedByFilterPerLoop: number;
    rowsRemovedByIndexRecheckPerLoop: number;
    reportedRowsExamined?: number;
    buffers: Record<string, number>;
  }[];
};
