import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { CreatePostDto } from './create-post.dto';

const errorsFor = (mediaUrls: unknown) =>
  validateSync(plainToInstance(CreatePostDto, { workspaceId: 'w', content: 'x', mediaUrls }));

describe('CreatePostDto.mediaUrls', () => {
  it('accepts no link and a public https link', () => {
    expect(errorsFor([])).toHaveLength(0);
    expect(errorsFor(['https://cdn.example.com/a.png?x=1'])).toHaveLength(0);
  });

  it.each([
    '/uploads/../../proc/self/environ',
    'http://localhost/uploads/../../../etc/passwd',
    'http://minio:9000/bucket/a.png',
    'https://minio/bucket/a.png',
    'file:///etc/passwd',
    'ftp://example.com/a.png',
  ])('refuses %s', (url) => {
    expect(errorsFor([url])).not.toHaveLength(0);
  });
});
