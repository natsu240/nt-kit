import { assert, test } from 'orca/testing'
import { parseDistroList } from './wsl'

test('動いている distro の一覧は UTF-8 でも BOM 付きの UTF-16LE でも小文字で読む', () => {
  assert.deepEqual([...parseDistroList(Buffer.from('Ubuntu\r\nDebian\r\n', 'utf8'))], ['ubuntu', 'debian'])
  assert.deepEqual([...parseDistroList(Buffer.from('\uFEFFUbuntu\r\n', 'utf16le'))], ['ubuntu'])
  assert.deepEqual([...parseDistroList(Buffer.from(''))], [])
})
