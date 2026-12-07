import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizePlugin, summarizeDevice, readableIntegrationName } from '../../src/modules/admin-config/presentation/integration-summary'

test('database plugin rows display actual plugin and process identifiers', () => {
  const row = summarizePlugin({process_type:'process.api',plugin_name:'supervisor',enabled:true},0)
  assert.equal(row.label,'Supervisor')
  assert.equal(row.detail,'process.api / supervisor')
  assert.equal(row.enabled,true)
})

test('plugin labels preserve technical acronyms and split identifiers', () => {
  assert.equal(readableIntegrationName('doms-jpl'),'DOMS JPL')
  assert.equal(readableIntegrationName('kenyaFiscalApi'),'Kenya Fiscal API')
  assert.equal(readableIntegrationName('pos_proxy'),'POS Proxy')
})

test('camelCase compatibility and disabled rows retain their identity', () => {
  const row = summarizePlugin({processType:'process.api',pluginName:'pos_proxy',enabled:false},0)
  assert.equal(row.label,'POS Proxy')
  assert.equal(row.detail,'process.api / pos_proxy')
  assert.equal(row.enabled,false)
})

test('composite keys distinguish processes and remain stable across ordering', () => {
  const row = {station_id:'station',process_type:'process.api',plugin_name:'supervisor',enabled:true}
  assert.equal(summarizePlugin(row,0).key,summarizePlugin(row,2).key)
  assert.notEqual(summarizePlugin(row,0).key,summarizePlugin({...row,process_type:'process.worker'},0).key)
})

test('device summary displays both device type and instance key', () => {
  const row = summarizeDevice({device_type:'printer',device_key:'default',enabled:true},0)
  assert.equal(row.label,'Printer – Default')
  assert.equal(row.detail,'printer / default')
  assert.notEqual(row.key,summarizeDevice({device_type:'printer',device_key:'receipt',enabled:true},0).key)
  assert.equal(summarizeDevice({deviceType:'printer',deviceKey:'receipt',enabled:false},0).label,'Printer – Receipt')
})

test('missing identity or enabled value does not invent an active named integration', () => {
  assert.equal(summarizePlugin({},0).label,'Unnamed plugin')
  assert.equal(summarizePlugin({},0).enabled,false)
  assert.equal(summarizeDevice({},0).label,'Unnamed device')
  assert.equal(summarizeDevice({},0).enabled,false)
})

test('summary never exposes arbitrary configuration values', () => {
  const summary = summarizePlugin({plugin_name:'supervisor',process_type:'process.api',enabled:true,config_json:{password:'private-value'}},0)
  assert.doesNotMatch(JSON.stringify(summary),/private-value/)
})
