// Copyright Contributors to the OpenSearch project.

// Sends load to the API layer only.
// Postgres should be populated in beforeAll() and assume there's no other load from the indexer.

describe('API Load', () => {
  beforeAll(() => {
    // Populate Postgres
  })

  it.todo('should send load to the API layer')
  it.todo('should validate API response time')
  it.todo('should validate Postgres CPU usage')
  it.todo('should validate Postgres memory usage')
  it.todo('should validate API CPU usage')
  it.todo('should validate API memory usage')
})
