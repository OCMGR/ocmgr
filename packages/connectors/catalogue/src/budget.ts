import { IngestValidationError } from '@ocmgr/core';

/** Shared by JSON deliveries and CSV pages, including intermediate mapping work. */
export const MAPPING_PAGE_BYTES = 16 * 1024 * 1024;
export const MAPPING_PAGE_VALUES = 50_000;
export const MAPPING_RECORD_BYTES = 8 * 1024 * 1024;
export const MAPPING_RECORD_VALUES = 8192;
/**
 * What each record adds to a default page budget.
 *
 * A fixed page ceiling cannot be right for both a 3-row delivery and a
 * 5,000-row CSV page: an ordinary Common Room export row costs about fifty
 * values once intermediate work is counted, so a flat 50,000 would refuse the
 * default `rowsPerPage` from about the thousandth row. The page therefore grows
 * by a fixed allowance per record — generous for any shipped
 * mapping, far below what one record may spend on its own — plus a multiple of
 * the record's own input bytes. Amplification stays bounded twice: per record
 * by the record budget, and per page by this allowance, so a mapping whose rows
 * each fan out into hundreds of values is still refused on a full page.
 */
export const MAPPING_PAGE_VALUES_PER_RECORD = 256;
export const MAPPING_PAGE_BYTES_PER_INPUT_BYTE = 8;

export class MappingBudget {
  private bytes = 0;
  private values = 0;
  private maxBytes: number;
  private maxValues: number;
  /** Only a default page budget grows with its records; explicit ceilings stay fixed. */
  private readonly grows: boolean;
  constructor(
    maxBytes?: number,
    maxValues?: number,
    private readonly parent?: MappingBudget,
  ) {
    this.grows = maxBytes === undefined && maxValues === undefined && parent === undefined;
    this.maxBytes = maxBytes ?? MAPPING_PAGE_BYTES;
    this.maxValues = maxValues ?? MAPPING_PAGE_VALUES;
  }

  /** A record's own budget. `inputBytes` is what the record read, when known. */
  record(inputBytes = 0): MappingBudget {
    if (this.grows) {
      this.maxBytes += MAPPING_PAGE_BYTES_PER_INPUT_BYTE * inputBytes;
      this.maxValues += MAPPING_PAGE_VALUES_PER_RECORD;
    }
    return new MappingBudget(MAPPING_RECORD_BYTES, MAPPING_RECORD_VALUES, this);
  }

  charge(bytes: number, values = 0): void {
    if (bytes > this.maxBytes - this.bytes || values > this.maxValues - this.values)
      throw new IngestValidationError(
        'Mapping exceeds its resource budget; split the delivery, reduce rowsPerPage, or simplify the mapping and multi-value cells.',
      );
    this.parent?.charge(bytes, values);
    this.bytes += bytes;
    this.values += values;
  }

  text(value: string, values = 0): void {
    this.charge(Buffer.byteLength(value), values);
  }
}
