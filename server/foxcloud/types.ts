export interface FoxCloudResponse<T> {
  errno: number;
  result: T;
}

export type DeviceQueryResponse = FoxCloudResponse<DeviceQueryBody[]>;

export interface DeviceQueryBody {
  deviceSN: string;
  datas: {
    variable: string;
    unit: string;
    name: string;
    value: number;
  }[];
}

// One entry per variable. With dimension 'day', `values` has one total per hour, starting at midnight.
export type ReportQueryResponse = FoxCloudResponse<{
  variable: string;
  unit: string;
  values: number[];
}[]>;

// One period of the inverter's Mode Scheduler, as /op/v1/device/scheduler/get returns it and /enable takes it.
// End times are inclusive: 00:00-23:59 is the whole day.
export interface SchedulerGroup {
  enable: number;
  startHour: number;
  startMinute: number;
  endHour: number;
  endMinute: number;
  workMode: string;
  // Never discharge below this while on grid, %.
  minSocOnGrid: number;
  // ForceCharge: charge up to this %. ForceDischarge: discharge down to it.
  fdSoc: number;
  // ForceCharge/ForceDischarge power, W.
  fdPwr: number;
  maxSoc: number;
}

export type SchedulerResponse = FoxCloudResponse<{ enable: number; groups: SchedulerGroup[] }>;
