export type Difficulty = 'simple' | 'moderate' | 'challenging';
export type MethodId = 'baseline' | 'schema-linking' | 'value-retrieval' | 'knowledge' | 'decomposition' | 'multi-path' | 'execution-selector';
export type ComponentId = Exclude<MethodId, 'baseline'>;
export interface ExperimentGroup { id: string; name: string; color: string; components: ComponentId[] }
export interface TraceStep { title: string; kind: 'input' | 'process' | 'output'; summary: string; content?: string }

export interface ModelConfig { baseUrl: string; apiKey: string; model: string; selectorModel: string; temperature: number }
export interface ExperimentCase { questionId: number; dbId: string; question: string; evidence: string; goldSql: string; difficulty: Difficulty; corrected?: boolean }
export interface CaseResult extends ExperimentCase { predictedSql?: string; candidates?: string[]; correct: boolean; comparisonMode?: 'exact' | 'column-subset' | 'mismatch'; durationMs: number; error?: string; preview?: Record<string, unknown>[]; goldPreview?: Record<string, unknown>[]; predictedRowCount?: number; goldRowCount?: number; trace?: TraceStep[] }
export interface RunSummary { method: string; groupId?: string; total: number; correct: number; accuracy: number; durationMs: number; byDifficulty: Record<Difficulty, { correct: number; total: number }>; results: CaseResult[] }
