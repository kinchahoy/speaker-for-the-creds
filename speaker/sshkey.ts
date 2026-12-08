import ssh2 from 'ssh2'

// ssh2 bug https://github.com/mscdex/ssh2/issues/1513 (fix open in PR 1533): it drops leading zero bytes of an ed25519
// public key, which breaks 1 key in 256.
// Make another until the public blob has its full 51 bytes.
export function newSshKey(comment = ''): { private: string; public: string } {
  for (let attempt = 0; attempt < 20; attempt++) {
    const key = ssh2.utils.generateKeyPairSync('ed25519', { comment })
    if (Buffer.from(key.public.split(' ')[1], 'base64').length === 51)
      return { private: key.private, public: key.public }
  }
  throw new Error('ssh2 made no whole ed25519 key in 20 tries')
}
