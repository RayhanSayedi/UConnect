import { describe, it, expect } from 'vitest';
import { parseDiagnosticLine } from '../src/build/diagnostics';

describe('parseDiagnosticLine', () => {
  it('parses UHT-style error', () => {
    const p = parseDiagnosticLine('/proj/Source/Foo.h(1): Error: #include found after .generated.h file');
    expect(p).not.toBeNull();
    expect(p!.file).toBe('/proj/Source/Foo.h');
    expect(p!.line).toBe(0);
    expect(p!.severity).toBe('error');
    expect(p!.message).toContain('.generated.h');
  });

  it('parses clang-style error with column', () => {
    const p = parseDiagnosticLine('/proj/a.cpp(34,5): error: use of undeclared identifier');
    expect(p!.line).toBe(33);
    expect(p!.col).toBe(4);
    expect(p!.severity).toBe('error');
  });

  it('parses warning and fatal error', () => {
    expect(parseDiagnosticLine('/a.cpp(2): warning: unused variable')!.severity).toBe('warning');
    const f = parseDiagnosticLine('/a.cpp(2): fatal error: file not found');
    expect(f!.fatal).toBe(true);
    expect(f!.severity).toBe('error');
  });

  it('ignores non-diagnostic lines', () => {
    expect(parseDiagnosticLine('Result: Succeeded')).toBeNull();
    expect(parseDiagnosticLine('[3/3] Link libFoo.so')).toBeNull();
    expect(parseDiagnosticLine('Determining max actions')).toBeNull();
  });
});
