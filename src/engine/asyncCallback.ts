// SPDX-License-Identifier: BSD-3-Clause
/** React and timers discard return values. Surface unexpected rejections at that boundary. */
export function asyncCallback<Args extends unknown[]>(action: (...args: Args) => Promise<unknown>) {
  return (...args: Args): void => {
    void action(...args).catch(error => console.error('Async callback failed', error));
  };
}
