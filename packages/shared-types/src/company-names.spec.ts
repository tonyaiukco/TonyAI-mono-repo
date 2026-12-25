import { describe, expect, it } from 'vitest';
import { foldCompanyName, sameCompanyName } from './company-names';

describe('foldCompanyName — one company name, written many ways (Phase 3, item 06; design D5)', () => {
  it('ignores case and Turkish letter variants', () => {
    expect(sameCompanyName('Sınamacı Metal Rafineri A.Ş.', 'SINAMACI METAL RAFİNERİ A.Ş.')).toBe(true);
    expect(sameCompanyName('İŞÇİ ĞÜÖ ıI', 'isci guo ii')).toBe(true);
    expect(sameCompanyName('Metal', 'METAL')).toBe(true);
  });

  it('ignores spaces and punctuation', () => {
    expect(sameCompanyName('Ornega  Kuzey', 'ornega-kuzey')).toBe(true);
    expect(sameCompanyName('TonyAI, Lojistik.', 'Tonyai Lojistik')).toBe(true);
  });

  it('makes the forms of a joint-stock company equal: A.Ş. = AŞ = A. Ş. = ANONİM ŞİRKETİ', () => {
    const forms = ['Sınamacı Metal Rafineri A.Ş.', 'Sınamacı Metal Rafineri AŞ', 'Sınamacı Metal Rafineri A. Ş.', 'SINAMACI METAL RAFİNERİ ANONİM ŞİRKETİ'];
    for (const form of forms) expect(sameCompanyName(form, forms[0])).toBe(true);
  });

  it('makes the forms of a limited company equal: LTD. ŞTİ. = LTD ŞTİ = LİMİTED ŞİRKETİ', () => {
    expect(sameCompanyName('Örnek Gıda Ltd. Şti.', 'ÖRNEK GIDA LİMİTED ŞİRKETİ')).toBe(true);
    expect(sameCompanyName('Örnek Gıda LTD ŞTİ', 'Örnek Gıda Limited Şirketi')).toBe(true);
  });

  it('expands SAN., TİC. and DAĞ.', () => {
    expect(sameCompanyName('Ornega Gaz Dağ. San. ve Tic. A.Ş.', 'Ornega Gaz Dağıtım Sanayi ve Ticaret Anonim Şirketi')).toBe(true);
  });

  it('a company type is made equal, never removed: "Metal A.Ş." is not "Metal"', () => {
    expect(sameCompanyName('Metal A.Ş.', 'Metal')).toBe(false);
    expect(sameCompanyName('Metal A.Ş.', 'Metal Ltd. Şti.')).toBe(false);
  });

  it('a name that only contains another, or resembles it, is not equal', () => {
    expect(sameCompanyName('Sınamacı Metal Rafineri A.Ş.', 'Sınamacı Metal A.Ş.')).toBe(false);
    expect(sameCompanyName('Ornega Kuzey', 'Ornega Kuzey Filo')).toBe(false);
    expect(sameCompanyName('Metal', 'Metali')).toBe(false);
  });

  it('a blank name equals nothing, itself included', () => {
    expect(foldCompanyName(' ... ')).toBe('');
    expect(sameCompanyName(' ', ' ')).toBe(false);
    expect(sameCompanyName(null, 'x')).toBe(false);
  });

  it('keeps the letters of another script: the same name matches, a different one does not (review P2)', () => {
    expect(sameCompanyName('東京電力', '東京電力')).toBe(true);
    expect(sameCompanyName('東京電力', ' 東京電力 ')).toBe(true);
    expect(sameCompanyName('東京 A.Ş.', '京都 A.Ş.')).toBe(false);
    expect(sameCompanyName('東京 A.Ş.', '東京 Anonim Şirketi')).toBe(true);
    expect(sameCompanyName('Газпром', 'газпром')).toBe(true);
    expect(sameCompanyName('Газпром', 'Лукойл')).toBe(false);
    expect(foldCompanyName('東京電力')).not.toBe('');
    // A vowel sign is part of the name in scripts that write vowels as marks.
    expect(sameCompanyName('दिन', 'दीन')).toBe(false);
    expect(sameCompanyName('दिन', 'दिन')).toBe(true);
    // A company type written without its space is the same type (fifth review, P2).
    expect(foldCompanyName('Örnek AnonimŞirketi')).toBe(foldCompanyName('Örnek Anonim Şirketi'));
    expect(sameCompanyName('Örnek AnonimŞirketi', 'Örnek A.Ş.')).toBe(true);
    expect(sameCompanyName('Örnek LimitedŞirketi', 'Örnek Ltd. Şti.')).toBe(true);
    expect(sameCompanyName('Örnek Ltd.Şti.', 'Örnek Limited Şirketi')).toBe(true);
    // …and still never removed: a type is made equal, not dropped.
    expect(sameCompanyName('Örnek AnonimŞirketi', 'Örnek')).toBe(false);
    // An abbreviation stays a word: "Kasan" is not "Ka Sanayi".
    expect(sameCompanyName('Kasan', 'Ka Sanayi')).toBe(false);
    // A mark that makes another script's letter stays (fourth review, P2).
    expect(sameCompanyName('Май', 'Маи')).toBe(false);
    expect(sameCompanyName('Май', 'МАЙ')).toBe(true);
    // Latin diacritics still fold, as Turkish letters do.
    expect(sameCompanyName('Şişecam A.Ş.', 'Sisecam AS')).toBe(true);
    expect(sameCompanyName('İstanbul Gübre', 'istanbul gubre')).toBe(true);
    expect(sameCompanyName('Café A.Ş.', 'Cafe AS')).toBe(true);
  });
});
