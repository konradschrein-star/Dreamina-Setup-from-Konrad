'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  computeCrc32Hex,
  signAwsV4,
  resolveUploadEndpoints,
  resolveMediaInput,
  uploadImageToDreamina,
  uploadVodMediaToDreamina,
} = require('../src/lib/dreamina-uploader');

describe('dreamina-uploader: ImageX & VOD AWS4 Signed Upload Pipeline', () => {
  it('computes standard IEEE 802.3 CRC32 and valid AWS4-HMAC-SHA256 Authorization headers', () => {
    assert.equal(computeCrc32Hex(Buffer.from('123456789', 'utf8')), 'cbf43926');
    assert.equal(computeCrc32Hex(Buffer.alloc(0)), '00000000');

    const auth = signAwsV4({
      method: 'GET',
      url: 'https://imagex16-normal-us-ttp.capcutapi.us/?Action=ApplyImageUpload&Version=2018-08-01&ServiceId=wopfjsm1ax&FileSize=123',
      headers: { 'x-amz-date': '20261129T180000Z', 'x-amz-security-token': 'sts_tok' },
      accessKeyId: 'AK_TEST',
      secretAccessKey: 'SK_TEST',
      sessionToken: 'sts_tok',
      region: 'us-east-1',
      service: 'imagex',
    });
    assert.ok(auth.startsWith('AWS4-HMAC-SHA256 Credential=AK_TEST/20261129/us-east-1/imagex/aws4_request, SignedHeaders=x-amz-date;x-amz-security-token, Signature='));
    assert.equal(auth.split('Signature=')[1].length, 64);
  });

  it('resolves regional ImageX & VOD hosts for US/CA vs SG/EU and prefers server upload_domain', () => {
    const us = resolveUploadEndpoints('US', {});
    assert.equal(us.imageHost, 'https://imagex16-normal-us-ttp.capcutapi.us');
    assert.equal(us.videoHost, 'https://vod16-normal-us-ttp.capcutapi.us');
    assert.equal(us.awsRegion, 'us-east-1');

    const de = resolveUploadEndpoints('DE', {});
    assert.equal(de.imageHost, 'https://imagex-normal-sg.capcutapi.com');
    assert.equal(de.videoHost, 'https://vod-normal-sg.capcutapi.com');
    assert.equal(de.awsRegion, 'ap-southeast-1');

    const override = resolveUploadEndpoints('US', { upload_domain: 'custom-edge.capcutapi.us', space_name: 'custom_space' });
    assert.equal(override.imageHost, 'https://custom-edge.capcutapi.us');
    assert.equal(override.spaceName, 'custom_space');
  });

  it('resolves data URIs, local files, already-uploaded descriptors, and blocks private SSRF URLs', async () => {
    const dataUri = `data:image/png;base64,${Buffer.from('PNGDATA123').toString('base64')}`;
    const fromData = await resolveMediaInput(dataUri);
    assert.equal(fromData.buffer.toString('utf8'), 'PNGDATA123');

    const alreadyImg = await resolveMediaInput({ imageUri: 'tos-alisg-i-wopfjsm1ax-sg/abc.png', width: 1280, height: 720 });
    assert.equal(alreadyImg.alreadyUploaded.uri, 'tos-alisg-i-wopfjsm1ax-sg/abc.png');
    assert.equal(alreadyImg.alreadyUploaded.width, 1280);

    const alreadyVid = await resolveMediaInput({ vid: 'v09044g40000test', duration: 6.5, width: 1280, height: 720 });
    assert.equal(alreadyVid.alreadyUploaded.vid, 'v09044g40000test');
    assert.equal(alreadyVid.alreadyUploaded.durationMs, 6500);

    const tmpFile = path.join(os.tmpdir(), `dm-up-${Date.now()}.bin`);
    fs.writeFileSync(tmpFile, Buffer.from('LOCALFILE'));
    try {
      const fromFile = await resolveMediaInput(tmpFile);
      assert.equal(fromFile.buffer.toString('utf8'), 'LOCALFILE');
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }

    await assert.rejects(
      () => resolveMediaInput('http://127.0.0.1:8080/secret.png'),
      /private\/loopback/i
    );
  });

  it('runs complete 4-step ImageX image upload and VOD video/audio upload with duration guard', async () => {
    const httpCalls = [];
    const mockRpc = {
      region: 'US',
      async getUploadToken(scene) {
        return {
          access_key_id: 'AK_LIVE',
          secret_access_key: 'SK_LIVE',
          session_token: `STS_${scene}`,
          space_name: scene === 2 ? 'wopfjsm1ax' : 'dreamina',
        };
      },
    };

    const mockHttp = async ({ method, url, headers, body }) => {
      httpCalls.push({ method, url, headers, body });
      if (url.includes('Action=ApplyImageUpload')) {
        return {
          ok: true,
          status: 200,
          json: {
            Result: {
              UploadAddress: {
                SessionKey: 'img_sess_1',
                UploadHosts: ['tos-up.capcutapi.us'],
                StoreInfos: [{ StoreUri: 'tos-us/img_001.png', Auth: 'tos_auth_img' }],
              },
            },
          },
        };
      }
      if (url.includes('Action=CommitImageUpload')) {
        return {
          ok: true,
          status: 200,
          json: {
            Result: {
              Results: [{ Uri: 'tos-us/img_001.png', UriStatus: 2000 }],
              PluginResult: [{ ImageWidth: 1920, ImageHeight: 1080, ImageFormat: 'png' }],
            },
          },
        };
      }
      if (url.includes('Action=ApplyUploadInner')) {
        return {
          ok: true,
          status: 200,
          json: {
            Result: {
              InnerUploadAddress: {
                UploadNodes: [
                  {
                    UploadHost: 'vod-up.capcutapi.us',
                    SessionKey: 'vod_sess_1',
                    Vid: 'v09044g40000demo',
                    StoreInfos: [{ StoreUri: 'tos-us/vid_001.mp4', Auth: 'tos_auth_vid' }],
                  },
                ],
              },
            },
          },
        };
      }
      if (url.includes('Action=CommitUploadInner')) {
        return {
          ok: true,
          status: 200,
          json: {
            Result: {
              Results: [
                {
                  Vid: 'v09044g40000demo',
                  VideoMeta: { Width: 1280, Height: 720, Duration: 5.2, Format: 'mp4', Codec: 'h264', Fps: 24 },
                },
              ],
            },
          },
        };
      }
      if (url.includes('/upload/v1/')) {
        assert.ok(headers['Content-CRC32']);
        assert.ok(headers.Authorization);
        return { ok: true, status: 200, json: { code: 2000, data: { crc32: headers['Content-CRC32'] } } };
      }
      throw new Error(`Unexpected upload HTTP call: ${url}`);
    };

    const imgRes = await uploadImageToDreamina({
      rpc: mockRpc,
      input: Buffer.from('FAKE_PNG_BYTES'),
      httpRequest: mockHttp,
    });
    assert.equal(imgRes.uri, 'tos-us/img_001.png');
    assert.equal(imgRes.width, 1920);
    assert.equal(imgRes.height, 1080);

    const vidRes = await uploadVodMediaToDreamina({
      rpc: mockRpc,
      input: Buffer.from('FAKE_MP4_BYTES'),
      fileType: 'video',
      httpRequest: mockHttp,
    });
    assert.equal(vidRes.vid, 'v09044g40000demo');
    assert.equal(vidRes.durationMs, 5200);
    assert.equal(vidRes.width, 1280);

    // Duration guard rejects clips > maxDurationSec
    await assert.rejects(
      () =>
        uploadVodMediaToDreamina({
          rpc: mockRpc,
          input: Buffer.from('FAKE_MP4_BYTES'),
          fileType: 'video',
          maxDurationSec: 4,
          httpRequest: mockHttp,
        }),
      (err) => err.code === 'VIDEO_DURATION_EXCEEDED'
    );

    assert.equal(httpCalls.length, 9);
  });
});
