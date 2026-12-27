// SPDX-License-Identifier: BSD-3-Clause
export type CpuArchitecture = 'ARM_CORTEX_M' | 'RISCV_RV32' | 'OTHER';

export type WorkspaceView =
  | 'workbench'
  | 'rtos-awareness'
  | 'rtos-trace'
  | 'live-graph'
  | 'fault-inspector'
  | 'elf-inspector'
  | 'probe-bridge';

export type CodeViewMode = 'mixed' | 'split' | 'source' | 'disassembly';

export type RadixFormat = 'hex' | 'dec' | 'bin';

export type WatchValueType = 'u8' | 'i8' | 'u16' | 'i16' | 'f64' | 'u32' | 'i32' | 'f32' | 'hex32';

export type UiDensity = 'compact' | 'standard';

export interface RiscvIsaExtensions {
  I: boolean;
  M: boolean;
  A: boolean;
  F: boolean;
  D: boolean;
  C: boolean;
  Zicsr: boolean;
  Zifencei: boolean;
  Zba: boolean;
  Zbb: boolean;
  Zbc: boolean;
  Zbs: boolean;
  /** Andes vendor extensions (DSP / performance / code density). */
  XAndes: boolean;
}

export interface ElfHeader {
  elfClass: 32 | 64;
  endianness: 'little' | 'big';
  type: number;
  typeName: string;
  machine: number;
  machineName: string;
  architecture: CpuArchitecture;
  isaString?: string;
  riscvExtensions?: RiscvIsaExtensions;
  floatAbi?: 'soft' | 'single' | 'double';
  version: number;
  entryPoint: number;
  phOff: number;
  shOff: number;
  flags: number;
  ehSize: number;
  phEntSize: number;
  phNum: number;
  shEntSize: number;
  shNum: number;
  shStrNdx: number;
}

export interface ElfProgramHeader {
  index: number;
  type: number;
  typeName: string;
  flags: number;
  flagsText: string;
  offset: number;
  vaddr: number;
  paddr: number;
  filesz: number;
  memsz: number;
  align: number;
}

export interface ElfSectionHeader {
  index: number;
  name: string;
  type: number;
  typeName: string;
  flags: number;
  flagsText: string;
  addr: number;
  offset: number;
  size: number;
  link: number;
  info: number;
  addralign: number;
  entsize: number;
  data: Uint8Array;
  region: 'FLASH' | 'RAM' | 'META';
}

export interface ElfSymbol {
  index: number;
  name: string;
  value: number;
  size: number;
  bind: 'LOCAL' | 'GLOBAL' | 'WEAK' | 'OTHER';
  type: 'NOTYPE' | 'OBJECT' | 'FUNC' | 'SECTION' | 'FILE' | 'OTHER';
  sectionIndex: number;
  sectionName: string;
}

export interface MemoryFootprint {
  flashUsed: number;
  flashCapacity: number;
  ramUsed: number;
  ramCapacity: number;
  flashSegments: Array<{ name: string; addr: number; size: number; color: string }>;
  ramSegments: Array<{ name: string; addr: number; size: number; color: string }>;
}

export interface DisasmInstruction {
  address: number;
  bytes: Uint8Array;
  bytesHex: string;
  size: 2 | 4;
  mnemonic: string;
  operands: string;
  isaExt?: string;
  comment?: string;
  symbolLabel?: string;
  branchTarget?: number;
  sourceFile?: string;
  sourceLine?: number;
}

export interface SourceLineMapping {
  file: string;
  line: number;
  text: string;
  addresses: number[];
}

export interface SourceFile {
  indexedAddress?: number;
  modified?: number;
  byteLength?: number;
  digest?: string;
  version?: 'verified' | 'mismatch' | 'changed' | 'newer';
  fromDwarf?: boolean;
  disk?: import('../engine/workspaceFiles').DiskFile;
  name: string;
  path?: string;
  language: 'c' | 'h' | 'asm' | 'ld' | 'text';
  isLocalMounted?: boolean;
  lines: SourceLineMapping[];
}

export interface DwarfStructField {
  name: string;
  offset: number;
  typeName: string;
  byteSize: number;
  kind: 'int' | 'uint' | 'float' | 'pointer' | 'struct' | 'array' | 'unknown';
  structTypeName?: string;
}

export interface DwarfTypeDef {
  name: string;
  byteSize: number;
  kind: 'base' | 'struct' | 'union' | 'typedef' | 'pointer' | 'array';
  fields?: DwarfStructField[];
  elementTypeName?: string;
  elementCount?: number;
}

export interface ScalarArray {
  count: number;
  stride: 1 | 2 | 4 | 8;
  kind: 'pointer' | 'float' | 'int' | 'uint';
}

export interface DwarfVariableDef {
  localFields?: DwarfStructField[];
  scalarKind?: string;
  array?: ScalarArray;
  name: string;
  address?: number;
  typeName: string;
  byteSize: number;
  scope: 'global' | 'local';
  isParameter?: boolean;
  subprogramName?: string;
  frameOffset?: number;
  registerIndex?: number;
  baseRegIndex?: number;
  baseRegOffset?: number;
}

export interface LiveLocalVariable {
  readOnly?: boolean;
  byteSize?: number;
  name: string;
  typeName: string;
  isParameter: boolean;
  locationLabel: string;
  address?: number;
  valueText: string;
  hexText: string;
  rawValue: number;
  watchType: WatchValueType;
}

export interface SwoItmPacket {
  id: number;
  timestampMs: number;
  port: number;
  kind: 'itm' | 'semihost' | 'uart';
  text: string;
}

export interface CmsisPackSummary {
  fileName: string;
  vendor: string;
  packName: string;
  version: string;
  deviceNames: string[];
  flashBase?: number;
  flashSizeKB?: number;
  ramBase?: number;
  ramSizeKB?: number;
  svdFileName?: string;
  flmFileName?: string;
  svdPeripheralsCount: number;
}

export interface TargetCoreSlot {
  index: number;
  label: string;
  arch: 'ARM_CORTEX_M' | 'RISCV_RV32';
  apOrHart: number;
}

export interface GpioPinState {
  pin: number;
  name: string;
  high: boolean;
  output: boolean;
}

export interface InstructionTraceEntry {
  seq: number;
  address: number;
  cycle: number;
  symbolName?: string;
  mnemonic?: string;
  operands?: string;
}

export interface SvdEnumValue {
  name: string;
  value: number;
  description?: string;
  inferred?: boolean;
}

export interface ParsedElfImage {
  disk?: import('../engine/workspaceFiles').DiskFile;
  workspaceKey?: string;
  restoredFromCache?: boolean;
  nativeImageId?: number;
  wasmImageId?: number;
  modified?: number;
  sourceVersions?: Record<string, { md5?: string; size: number; timestamp: number }>;
  noncacheable?: [number, number][];
  id: string;
  fileName: string;
  fileSize: number;
  header: ElfHeader;
  programHeaders: ElfProgramHeader[];
  sections: ElfSectionHeader[];
  symbols: ElfSymbol[];
  footprint: MemoryFootprint;
  instructions: DisasmInstruction[];
  sourceFiles: SourceFile[];
  dwarfStats?: {
    unitCount: number;
    mappedAddresses: number;
    files: string[];
  };
  dwarfStatements?: number[];
  dwarfAddressLines?: Array<[number, string, number]>;
  dwarfTypes?: Record<string, DwarfTypeDef>;
  dwarfVariables?: DwarfVariableDef[];
  rawBytes: Uint8Array;
}

export interface RegisterBitField {
  name: string;
  bitRange: string;
  value: number;
  description: string;
}

export interface RegisterInfo {
  readOnly?: boolean;
  name: string;
  alias?: string;
  value: number;
  floatValue?: number;
  prevValue: number;
  changed: boolean;
  group: 'core' | 'fp' | 'special';
  bitFields?: RegisterBitField[];
}

export interface StackFrame {
  interrupt?: number;
  objects?: { index: number; name: string; address: number }[];
  inlineCalls?: { name: string; callFile?: string | null; callLine?: number | null }[];
  unavailableLocals?: { name: string; typeName: string; reason: 'noLocation' | 'outsideRange' | 'incomplete' }[];
  locals?: (Pick<LiveLocalVariable, 'name' | 'typeName' | 'isParameter' | 'locationLabel' | 'address' | 'readOnly'> & { raw: number; bitsHigh?: number; byteSize: number; scalarKind?: string })[];
  level: number;
  functionName: string;
  address: number;
  sp: number;
  sourceFile?: string;
  sourceLine?: number;
  argsSummary?: string;
}

export interface SourceAnchor {
  path: string;
  line: number;
  digest: string;
  before?: string;
  after?: string;
}

export interface Breakpoint {
  sync?: 'pending' | 'unknown';
  sourceAnchor?: SourceAnchor;
  extraAddresses?: number[];
  unresolved?: boolean;
  id: string;
  address: number;
  enabled: boolean;
  hitCount: number;
  symbolName?: string;
  symbolOffset?: number;
  sourceLocation?: string;
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
  temporary?: boolean;
  type: 'HW' | 'SW' | 'Auto';
}

export interface Watchpoint {
  sync?: 'pending' | 'unknown';
  id: string;
  address: number;
  size: number;
  access: 'write' | 'read' | 'rw';
  enabled: boolean;
  label?: string;
  slot: number;
}

export interface WatchChildField {
  bitsHigh?: number;
  changed?: boolean;
  previousText?: string;
  kind?: string;
  bits?: number;
  byteSize?: number;
  name: string;
  address: number;
  offset: number;
  typeName: string;
  valueText: string;
  rawValue: number;
}

/** Presentation only. Samples and symbol relocation always use the original watch. */
export interface ScopeChannelDisplay {
  alias?: string;
  unit?: string;
  yMin?: number;
  yMax?: number;
}

export interface WatchVariable extends ScopeChannelDisplay {
  haltOnly?: boolean;
  history?: { value: number; bits?: number; bitsHigh?: number }[];
  bitsHigh?: number;
  prevBitsHigh?: number;
  bits?: number;
  prevBits?: number;
  id: string;
  name: string;
  address: number;
  type: WatchValueType;
  value: number;
  prevValue: number;
  plotEnabled: boolean;
  color: string;
  typeName?: string;
  children?: WatchChildField[];
}

export interface SourcePathRule {
  search?: boolean;
  id: string;
  fromPrefix: string;
  toPrefix: string;
}

export interface ChipTargetProfile {
  id: string;
  vendor: string;
  name: string;
  core: string;
  riscvIsa?: string;
  /** Vendor family ISA descriptor from hpm_socs.yaml (e.g. RV32IMAFDC_Xandesdsp...). */
  coreArch?: string;
  arch: 'ARM_CORTEX_M' | 'RISCV_RV32';
  flashBase: number;
  flashSizeKB: number;
  ramBase: number;
  ramSizeKB: number;
  defaultTransport: 'ArmSwd' | 'ArmJtag' | 'RiscvJtag' | 'RiscvCjtag' | 'WchRvswd' | 'WchSdi';
  defaultClockHz: number;
  connectUnderResetRecommended?: boolean;
  multiCore?: string;
  trustZone?: boolean;
  svdHint?: string;
}

export interface ProbeXUsbDeviceInfo {
  id: string;
  source: 'webusb' | 'tauri-usb';
  vid: number;
  pid: number;
  serialNumber: string;
  productName: string;
  networkAddress?: string;
  manufacturerName?: string;
}

export interface ProfilingHotspot {
  functionName: string;
  demangledName: string;
  address: number;
  samples: number;
  percent: number;
  sourceFile?: string;
}

export interface WorkspaceProfile {
  version: 1 | 2;
  format?: 'probex-project';
  savedAt: string;
  elfFileName: string;
  architecture: CpuArchitecture;
  selectedChipId?: string;
  svdFileName?: string;
  flmFileName?: string;
  rttCtrlAddr: number;
  breakpoints: Array<{
    type?: Breakpoint['type'];
    address: number;
    enabled: boolean;
    symbolName?: string;
    symbolOffset?: number;
    sourceLocation?: string;
    sourceAnchor?: SourceAnchor;
    condition?: string;
    hitCondition?: string;
    logMessage?: string;
  }>;
  watchpoints: Array<{
    address: number;
    size: number;
    access: 'write' | 'read' | 'rw';
    enabled: boolean;
    label?: string;
  }>;
  watchVariables: Array<Pick<WatchVariable, 'name' | 'address' | 'type' | 'plotEnabled' | 'haltOnly' | 'typeName' | keyof ScopeChannelDisplay>>;
  pathRules?: SourcePathRule[];
  probexWsUrl: string;
  layout?: { leftWidth: number; rightWidth: number; bottomHeight: number };
}

export interface CrashDumpBundle {
  format: 'probex-crash-dump';
  version: 1;
  capturedAt: string;
  elfFileName: string;
  architecture: CpuArchitecture;
  chipId?: string;
  pc: number;
  cycle: number;
  registers: RegisterInfo[];
  stackFrames: StackFrame[];
  fault: FaultDiagnosticReport;
  rtos: RtosSnapshot;
  watchVariables: WatchVariable[];
  memorySlices: Array<{
    name: string;
    baseAddr: number;
    writable: boolean;
    dataBase64: string;
  }>;
  rttTail: RttLogEntry[];
  notes?: string;
}

export interface WaveformSample {
  timestampMs: number;
  cycle: number;
  gapBefore?: boolean;
  values: Record<string, number>;
  irqEvent?: string;
}

export interface PeripheralRegisterField {
  name: string;
  bits: string;
  lsb?: number;
  msb?: number;
  bitWidth?: number;
  value: number;
  access?: 'RW' | 'RO' | 'WO';
  modifiedWriteValues?: string;
  readAction?: string;
  description?: string;
  enumeratedValues?: SvdEnumValue[];
}

export interface PeripheralInterrupt {
  name: string;
  value: number;
  description?: string;
}

export interface PeripheralRegister {
  sizeBits?: number;
  readAction?: boolean;
  readActionType?: string;
  modifiedWriteValues?: string;
  reserved?: boolean;
  resetValue?: number;
  resetMask?: number;
  alternateGroup?: string;
  name: string;
  offset: number;
  address: number;
  value: number;
  prevValue: number;
  access: 'RW' | 'RO' | 'WO';
  description: string;
  fields?: PeripheralRegisterField[];
}

export interface PeripheralDef {
  name: string;
  groupName?: string;
  baseAddress: number;
  description: string;
  interrupts?: PeripheralInterrupt[];
  registers: PeripheralRegister[];
}

export interface RttLogEntry {
  id: number;
  timestampMs: number;
  channel: 'RTT0' | 'RTT1';
  level: 'INFO' | 'WARN' | 'ERR' | 'CMD';
  terminalText?: string;
  message: string;
}

export interface GdbPacketLog {
  id: number;
  timestamp: string;
  direction: 'TX' | 'RX' | 'SYS';
  raw: string;
  summary: string;
}

export type TargetBackendKind = 'simulator' | 'probex-v2' | 'binary-ws' | 'native-ipc' | 'gdb-ws';

export type DesktopHostKind = 'tauri' | 'electron' | 'browser';

export interface BinaryStreamMetrics {
  framesRx: number;
  bytesRx: number;
  rpcTx: number;
  rpcRx: number;
  lastLatencyMs: number | null;
}

export interface ProbeConnectionState {
  mode: 'simulator' | 'probex-v2' | 'binary-ws' | 'native-ipc' | 'gdb-ws' | 'webusb';
  activeBackend: TargetBackendKind;
  hostEnvironment: DesktopHostKind;
  nativeSandboxEnabled: boolean;
  wsUrl: string;
  binaryWsUrl: string;
  probexWsUrl: string;
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  probeName: string;
  errorMessage?: string;
  metrics: BinaryStreamMetrics;
  packets: GdbPacketLog[];
}

export type ExecutionStatus = 'halted' | 'running' | 'fault' | 'uncertain';

export interface MemoryRegionSlice {
  name: string;
  baseAddr: number;
  data: Uint8Array;
  writable: boolean;
}

export type RtosKernelType = 'freertos' | 'zephyr' | 'rt-thread';

export type RtosTaskState = 'Running' | 'Interrupted' | 'Ready' | 'Blocked' | 'Suspended';

export interface RtosTaskInfo {
  securityState?: 'secure' | 'non-secure' | 'unknown';
  savedContext?: {frameSp:number; fp?:number; ra?:number; registers?: Record<string, number>};
  id: string;
  name: string;
  tcbAddr: number;
  state: RtosTaskState;
  priority: number;
  basePriority: number;
  stackBase: number;
  stackSize: number;
  stackUsed: number;
  stackHighWater: number;
  fillEstimate?: { byte: number; untouchedPrefix: number };
  cpuPercent: number;
  runtimeUs: number;
  pc: number;
  sp: number;
  blockReason?: string;
  stackFrames: StackFrame[];
}

export interface RtosSyncObject {
  id: string;
  name: string;
  kind: 'Queue' | 'Semaphore' | 'Mutex' | 'EventGroup';
  address: number;
  count: number;
  maxCount: number;
  ownerTask?: string;
  waitingTasks: string[];
}

export interface RtosTimerInfo {
  id: string;
  name: string;
  periodMs: number;
  remainingMs: number;
  autoReload: boolean;
  active: boolean;
  callbackName: string;
}

export interface SystemViewLane {
  id: string;
  name: string;
  shortName: string;
  kind: 'isr' | 'task' | 'idle';
  priority: number;
  colorIdx: number;
}

export interface SystemViewSegment {
  id: number;
  laneId: string;
  startUs: number;
  endUs: number;
  label: string;
  preempted?: boolean;
}

export interface SystemViewEvent {
  id: number;
  timestampUs: number;
  laneId: string;
  contextName: string;
  type: 'ISR_ENTER' | 'ISR_EXIT' | 'TASK_START' | 'TASK_STOP' | 'TASK_READY' | 'SYNC' | 'USER';
  apiName: string;
  detail: string;
}

export interface RtosSnapshot {
  hart?: number;
  kernel: RtosKernelType | 'ucos-iii' | 'threadx' | 'nuttx';
  kernelVersion: string;
  kernelSymbol: string;
  currentTaskPointerAddress?: number;
  tickCount: number;
  tickRateHz: number;
  activeTaskId: string;
  heapUsed: number;
  heapTotal: number;
  tasks: RtosTaskInfo[];
  syncObjects: RtosSyncObject[];
  timers: RtosTimerInfo[];
  lanes: SystemViewLane[];
  cpuLoad: {
    isrPercent: number;
    taskPercent: number;
    idlePercent: number;
  };
}

export type SignalWaveTriggerMode = 'off' | 'auto' | 'normal' | 'single';
export type SignalWaveTriggerEdge = 'rising' | 'falling';

export interface SignalWaveTriggerConfig {
  mode: SignalWaveTriggerMode;
  channelId: string;
  edge: SignalWaveTriggerEdge;
  level: number;
}

export type FaultSeverity = 'none' | 'warning' | 'critical';

export interface ArmFaultRegisters {
  hfsr: number;
  cfsr: number;
  mmfar: number;
  bfar: number;
  shcsr: number;
  dfsr: number;
  afsr: number;
  sfsr?: number;
  sfar?: number;
  currentSecurity?: 'secure' | 'non-secure' | 'unknown';
  excReturn: number | null;
  stackedFrame: null | {
    r0: number;
    r1: number;
    r2: number;
    r3: number;
    r12: number;
    lr: number;
    pc: number;
    xpsr: number;
    sp: number;
  };
}

export interface RiscvFaultRegisters {
  mcause: number;
  mepc: number;
  mtval: number;
  mstatus: number;
  mtvec: number;
  mie: number;
  mip: number;
  savedContext: {
    ra: number;
    sp: number;
    a0?: number;
    a1?: number;
    t0?: number;
    s0?: number;
  };
}

export interface DecodedFaultFlag {
  id: string;
  register: string;
  subGroup?: string;
  bit: string;
  name: string;
  active: boolean;
  summary: string;
}

export interface FaultRootCause {
  id: string;
  title: string;
  confidence: 'High' | 'Medium' | 'Low';
  category:
    | 'Memory'
    | 'Instruction'
    | 'Arithmetic'
    | 'Stack / RTOS'
    | 'Peripheral / Bus'
    | 'Interrupt / State';
  evidence: string;
  explanation: string;
  remediation: string[];
}

export interface FaultScenarioPreset {
  id: string;
  arch: 'ARM_CORTEX_M' | 'RISCV_RV32';
  label: string;
  shortTag: string;
  description: string;
}

export interface FaultDiagnosticReport {
  hasFault: boolean;
  severity: FaultSeverity;
  architecture: CpuArchitecture;
  exceptionName: string;
  exceptionCode: string;
  escalatedFrom?: string;
  capturedAtMs: number;
  scenarioId?: string;
  faultPc: number | null;
  returnAddr: number | null;
  faultAddress: number | null;
  faultAddressValid: boolean;
  faultAddressLabel: string;
  faultSymbol?: string;
  faultSource?: string;
  faultInstruction?: string;
  activeTaskName?: string;
  stackPointer: number | null;
  stackOverflowSuspected: boolean;
  excReturnDecoded?: string;
  armRegs?: ArmFaultRegisters;
  riscvRegs?: RiscvFaultRegisters;
  secureFault?: { codes: string[]; faultAddress?: number; summary: string };
  flags: DecodedFaultFlag[];
  rootCauses: FaultRootCause[];
}
