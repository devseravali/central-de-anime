import { SeedInputError } from './relatorio';

export function assertSequenceIsolation(): void {
  throw new SeedInputError('Sequences em validation bloqueadas: isolamento operacional do host ainda nao comprovado.');
}
